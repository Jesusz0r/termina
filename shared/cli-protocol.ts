/**
 * Wire contract between the `termina` CLI client and the app's local control
 * server. Pure TypeScript: no Electron, no filesystem, no socket I/O.
 */
import { isAbsolute, resolve, sep } from "node:path";
import type { VerifyState } from "./types.ts";

/** One newline-delimited JSON message, request or response. */
export const MAX_CLI_MESSAGE_BYTES = 64 * 1024;

export const CLI_SUBCOMMANDS = ["open", "verify", "preview", "attention"] as const;
export type CliSubcommand = (typeof CLI_SUBCOMMANDS)[number];

export type CliCommandRequest =
  | { type: "open"; target: string; cwd: string; noFocus?: boolean; terminalId?: string }
  | { type: "verify"; cwd: string; wait?: boolean; json?: boolean; terminalId?: string }
  | { type: "preview"; url: string; cwd: string; terminalId?: string }
  | { type: "attention"; json?: boolean };

export interface CliRequestEnvelope {
  token: string;
  command: CliCommandRequest;
}

export interface CliResponseEnvelope {
  ok: boolean;
  exitCode: number;
  message?: string;
  error?: string;
  data?: unknown;
}

/** Contents of `cli-control.json`, written by the running app. */
export interface CliControlDiscovery {
  pid: number;
  socketPath: string;
  token: string;
}

export function isCliSubcommand(arg: string | undefined): arg is CliSubcommand {
  return arg !== undefined && (CLI_SUBCOMMANDS as readonly string[]).includes(arg);
}

/**
 * Resolve `file[:line[:col]]`. The literal path is checked first so filenames
 * that themselves contain colons (`foo:12.ts`, `a:1:2`) win when they exist.
 */
export function parseOpenTarget(
  rawTarget: string,
  cwd: string,
  pathExists: (p: string) => boolean,
): { path: string; line?: number; column?: number } {
  const rawResolved = isAbsolute(rawTarget) ? resolve(rawTarget) : resolve(cwd, rawTarget);
  if (pathExists(rawResolved)) return { path: rawResolved };

  const lineColumn = /^(.*):([1-9]\d*):([1-9]\d*)$/.exec(rawTarget);
  if (lineColumn) {
    const base = resolve(cwd, lineColumn[1]);
    if (pathExists(base)) {
      return { path: base, line: Number(lineColumn[2]), column: Number(lineColumn[3]) };
    }
  }

  const lineOnly = /^(.*):([1-9]\d*)$/.exec(rawTarget);
  if (lineOnly) {
    const base = resolve(cwd, lineOnly[1]);
    if (pathExists(base)) return { path: base, line: Number(lineOnly[2]) };
  }

  // No base file on disk yet: keep a clean line/column parse so the editor can
  // open a not-yet-created file at the requested position.
  if (lineColumn) {
    return { path: resolve(cwd, lineColumn[1]), line: Number(lineColumn[2]), column: Number(lineColumn[3]) };
  }
  if (lineOnly) return { path: resolve(cwd, lineOnly[1]), line: Number(lineOnly[2]) };
  return { path: rawResolved };
}

/** Longest project root containing `targetPath`, with a path-boundary match. */
export function matchLongestProjectRoot<T extends { canonicalRoot: string }>(
  projects: Iterable<T>,
  targetPath: string,
): T | null {
  let best: T | null = null;
  for (const project of projects) {
    const root = project.canonicalRoot;
    const prefix = root === "/" ? "/" : root.endsWith(sep) ? root : root + sep;
    if (targetPath !== root && !targetPath.startsWith(prefix)) continue;
    if (best === null || root.length > best.canonicalRoot.length) best = project;
  }
  return best;
}

/** CLI exit code for the last verify state: 0 pass, 1 fail, 2 everything else. */
export function verifyStateToExitCode(state: VerifyState | "idle"): number {
  switch (state) {
    case "pass":
      return 0;
    case "fail":
      return 1;
    default:
      return 2;
  }
}
