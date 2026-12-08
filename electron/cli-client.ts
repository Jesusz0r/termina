/**
 * Standalone Termina CLI client: parses subcommand arguments, discovers the
 * running app's authenticated control socket, and prints the response.
 *
 * Pure Node plus the shared protocol so the bundled `termina-cli.mjs` runs
 * without Electron. `bin/termina` routes subcommands here with the app's node.
 */
import { readFileSync, realpathSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_CLI_MESSAGE_BYTES,
  isCliSubcommand,
  type CliCommandRequest,
  type CliResponseEnvelope,
  type CliSubcommand,
} from "../shared/cli-protocol.ts";

export interface CliDiscoveryTarget {
  socketPath: string;
  token: string;
}

export type CliParseResult =
  | { kind: "command"; command: CliCommandRequest }
  | { kind: "help"; text: string }
  | { kind: "error"; message: string };

export interface CliClientDeps {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  send?: (target: CliDiscoveryTarget, command: CliCommandRequest) => Promise<CliResponseEnvelope>;
}

const OFFLINE_MESSAGE = "Termina is not running. Launch Termina first.\n";

const USAGE: Record<CliSubcommand, string> = {
  open: "Usage: termina open <file[:line[:col]]> [--no-focus]",
  verify: "Usage: termina verify [--wait] [--json]",
  preview: "Usage: termina preview <url>",
  attention: "Usage: termina attention [--json]",
};

function helpText(subcommand?: CliSubcommand): string {
  if (subcommand) return `${USAGE[subcommand]}\n`;
  return [
    "Usage: termina <command> [options]",
    "",
    "Commands:",
    "  open <file[:line[:col]]> [--no-focus]  Open a file at a line and column",
    "  verify [--wait] [--json]               Run verification for this project",
    "  preview <url>                          Open a URL in the preview pane",
    "  attention [--json]                     Show work that needs attention",
    "",
  ].join("\n");
}

function parseError(subcommand: CliSubcommand, message: string): CliParseResult {
  return { kind: "error", message: `${message}\n${USAGE[subcommand]}\n` };
}

export function parseCliArgs(argv: string[], cwd: string, terminalId?: string): CliParseResult {
  const [subcommand, ...rest] = argv;
  if (subcommand === undefined || subcommand === "-h" || subcommand === "--help") {
    return { kind: "help", text: helpText() };
  }
  if (!isCliSubcommand(subcommand)) {
    return { kind: "error", message: `Unknown command: ${subcommand}\n${helpText()}` };
  }
  if (rest.some((arg) => arg === "-h" || arg === "--help")) {
    return { kind: "help", text: helpText(subcommand) };
  }

  switch (subcommand) {
    case "open": {
      let target: string | undefined;
      let noFocus = false;
      for (const arg of rest) {
        if (arg === "--no-focus") {
          noFocus = true;
        } else if (arg.startsWith("-")) {
          return parseError(subcommand, `Unknown option for open: ${arg}`);
        } else if (target !== undefined) {
          return parseError(subcommand, `Unexpected argument for open: ${arg}`);
        } else {
          target = arg;
        }
      }
      if (target === undefined) return parseError(subcommand, "Missing file argument for open");
      return {
        kind: "command",
        command: {
          type: "open",
          target,
          cwd,
          ...(noFocus ? { noFocus: true } : {}),
          ...(terminalId ? { terminalId } : {}),
        },
      };
    }
    case "verify": {
      let wait = false;
      let json = false;
      for (const arg of rest) {
        if (arg === "--wait") wait = true;
        else if (arg === "--json") json = true;
        else if (arg.startsWith("-")) return parseError(subcommand, `Unknown option for verify: ${arg}`);
        else return parseError(subcommand, `Unexpected argument for verify: ${arg}`);
      }
      return {
        kind: "command",
        command: {
          type: "verify",
          cwd,
          ...(wait ? { wait: true } : {}),
          ...(json ? { json: true } : {}),
          ...(terminalId ? { terminalId } : {}),
        },
      };
    }
    case "preview": {
      let url: string | undefined;
      for (const arg of rest) {
        if (arg.startsWith("-")) return parseError(subcommand, `Unknown option for preview: ${arg}`);
        if (url !== undefined) return parseError(subcommand, `Unexpected argument for preview: ${arg}`);
        url = arg;
      }
      if (url === undefined) return parseError(subcommand, "Missing URL argument for preview");
      return {
        kind: "command",
        command: { type: "preview", url, cwd, ...(terminalId ? { terminalId } : {}) },
      };
    }
    case "attention": {
      let json = false;
      for (const arg of rest) {
        if (arg === "--json") json = true;
        else if (arg.startsWith("-")) return parseError(subcommand, `Unknown option for attention: ${arg}`);
        else return parseError(subcommand, `Unexpected argument for attention: ${arg}`);
      }
      return { kind: "command", command: { type: "attention", ...(json ? { json: true } : {}) } };
    }
  }
}

function defaultUserDataDir(env: NodeJS.ProcessEnv): string {
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "Termina");
  return join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "Termina");
}

function readDiscoveryFile(path: string): CliDiscoveryTarget | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const { socketPath, token } = parsed as Record<string, unknown>;
    if (typeof socketPath !== "string" || socketPath.length === 0) return null;
    if (typeof token !== "string" || token.length === 0) return null;
    return { socketPath, token };
  } catch {
    return null;
  }
}

/** Explicit environment first, then the running app's discovery file. */
export function resolveCliDiscovery(env: NodeJS.ProcessEnv = process.env): CliDiscoveryTarget | null {
  const socketPath = env.TERMINA_CLI_SOCK;
  const token = env.TERMINA_CLI_TOKEN;
  if (socketPath && token) return { socketPath, token };
  const userDataDir = env.TERMINA_USER_DATA_DIR || defaultUserDataDir(env);
  return readDiscoveryFile(join(userDataDir, "cli-control.json"));
}

function parseResponse(raw: string): CliResponseEnvelope | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (typeof record.ok !== "boolean" || !Number.isSafeInteger(record.exitCode)) return null;
  const response: CliResponseEnvelope = { ok: record.ok, exitCode: record.exitCode as number };
  if (typeof record.message === "string") response.message = record.message;
  if (typeof record.error === "string") response.error = record.error;
  if (record.data !== undefined) response.data = record.data;
  return response;
}

/** One newline-delimited request/response over the control socket. */
export function sendCliRequest(
  target: CliDiscoveryTarget,
  command: CliCommandRequest,
): Promise<CliResponseEnvelope> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(target.socketPath);
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(error);
    };
    socket.on("error", fail);
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ token: target.token, command })}\n`);
    });
    socket.on("data", (chunk: Buffer) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > MAX_CLI_MESSAGE_BYTES) {
        fail(new Error("Response too large"));
        return;
      }
      chunks.push(chunk);
      if (!chunk.includes(0x0a)) return;
      const line = Buffer.concat(chunks).toString("utf8");
      const response = parseResponse(line.slice(0, line.indexOf("\n")));
      if (response === null) {
        fail(new Error("Invalid response from Termina"));
        return;
      }
      settled = true;
      socket.end();
      resolve(response);
    });
    socket.on("end", () => {
      if (!settled) fail(new Error("Termina closed the connection without a response"));
    });
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Human-readable attention overview; unknown shapes fall back to JSON. */
export function formatAttentionText(data: unknown): string {
  if (!isPlainRecord(data)) return JSON.stringify(data ?? null, null, 2);
  if (!Array.isArray(data.projects) && !Array.isArray(data.items)) return JSON.stringify(data, null, 2);
  const lines: string[] = [];
  if (Array.isArray(data.projects)) {
    for (const project of data.projects) {
      if (!isPlainRecord(project)) continue;
      const name = typeof project.name === "string" ? project.name : "project";
      const working = typeof project.working === "number" ? project.working : 0;
      const attention = typeof project.attentionCount === "number" ? project.attentionCount : 0;
      lines.push(`${name}: ${working} working, ${attention} need attention`);
    }
  }
  if (Array.isArray(data.items)) {
    for (const item of data.items) {
      if (!isPlainRecord(item)) continue;
      const reason = typeof item.reason === "string" ? item.reason : "attention";
      const task = typeof item.taskText === "string" && item.taskText.length > 0 ? item.taskText : reason;
      lines.push(`- ${task} (${reason})`);
    }
  }
  return lines.length > 0 ? lines.join("\n") : "No attention needed.";
}

/**
 * Run one CLI invocation and return its exit code. Never exits the process so
 * tests can drive it directly.
 */
export async function runCliClient(argv: string[], deps: CliClientDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? process.cwd();
  const stdout = deps.stdout ?? ((text: string) => { process.stdout.write(text); });
  const stderr = deps.stderr ?? ((text: string) => { process.stderr.write(text); });
  const send = deps.send ?? sendCliRequest;

  const parsed = parseCliArgs(argv, cwd, env.TERMINA_TERMINAL_ID || undefined);
  if (parsed.kind === "help") {
    stdout(parsed.text);
    return 0;
  }
  if (parsed.kind === "error") {
    stderr(parsed.message);
    return 2;
  }

  const command = parsed.command;
  const discovery = resolveCliDiscovery(env);
  if (discovery === null) {
    stderr(OFFLINE_MESSAGE);
    return 2;
  }

  let response: CliResponseEnvelope;
  try {
    response = await send(discovery, command);
  } catch {
    stderr(OFFLINE_MESSAGE);
    return 2;
  }

  const wantsJson = (command.type === "verify" || command.type === "attention") && command.json === true;
  if (wantsJson) {
    stdout(`${JSON.stringify(response.data ?? response, null, 2)}\n`);
  } else if (response.ok) {
    if (command.type === "attention") stdout(`${formatAttentionText(response.data)}\n`);
    else if (response.message) stdout(`${response.message}\n`);
  }
  if (!response.ok && response.error) stderr(`${response.error}\n`);
  return response.exitCode;
}

function isMainScript(): boolean {
  try {
    return process.argv[1] !== undefined
      && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainScript()) process.exit(await runCliClient(process.argv.slice(2)));
