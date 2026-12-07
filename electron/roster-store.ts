/**
 * Terminal roster persistence.
 *
 * terminal-roster.ts owns the on-disk shape (validation and detail bounds); this module owns
 * the roster file: path shaping, atomic load/save, and the per-roster commit
 * chain that preserves close/open ordering off the main loop. The terminal
 * runtime owns the store instance and save/drain; main decides when restore
 * runs and supplies live terminals plus model validation behind the
 * TerminalRosterHost seam.
 */
import { randomUUID } from "node:crypto";
import { mkdir, open, rename as fsRename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { syncParentDir } from "../shared/fsync.js";
import { reapWriteTemps } from "../shared/durable-write.js";
import type { ExternalCli, PlanTask, VerifyInfo } from "../shared/types.js";
import {
  MAX_ROSTER_FILE_BYTES,
  composeTerminalRoster,
  fitTerminalRoster,
  isRosterShellCwd,
  parseTerminalRoster,
  parseRosterPlan,
  type TerminalRosterEntry,
} from "./terminal-roster.js";

/** Minimal terminal surface roster persistence needs; AgentTerminalInstance is assignable. */
export interface RosterTerminal {
  readonly id: string;
  readonly type: "agent" | "shell";
  readonly shellPath?: string;
  readonly externalCli?: ExternalCli;
  readonly externalSessionId?: string | null;
  readonly cwd: string;
  readonly sessionId: string | null;
  readonly sessionFile: string | null;
  readonly model: string | null;
  readonly plan: PlanTask[];
  readonly verify: VerifyInfo;
  readonly verifyOutput: string | null;
}

/** Live reads into main-owned state, evaluated at call time. */
export interface TerminalRosterHost {
  usableModel(model: string | null | undefined): string | null;
  /** A failed save keeps the previous file. The host tells the user. */
  rosterSaveFailed?(message: string): void;
}

/** Roster file for a project session key (see ProjectKeyRegistry). */
export function rosterFilePath(userDataDir: string, sessionKey: string): string {
  return join(userDataDir, "terminal-rosters", `${sessionKey}.json`);
}

/** Roster load result. `setAside` names the copy of a damaged file. */
export type LoadedRoster = { exists: boolean; entries: TerminalRosterEntry[]; setAside?: string };

/** Move a damaged roster out of the save path so the next save cannot destroy it. */
async function setAside(path: string): Promise<LoadedRoster> {
  const aside = `${path}.corrupt-${Date.now()}`;
  try {
    await fsRename(path, aside);
    syncParentDir(path);
    return { exists: true, entries: [], setAside: aside };
  } catch (error) {
    console.warn(`[main] could not set aside damaged roster: ${(error as Error).message}`);
    return { exists: true, entries: [] };
  }
}

/** Load one roster file. A present but unreadable roster reports exists so a
 * corrupt file is never mistaken for first launch. */
export async function loadRosterFile(path: string): Promise<LoadedRoster> {
  // Saves leave temps only on a crash; one sweep per load clears them.
  await reapWriteTemps(path);
  let info;
  try {
    info = await stat(path);
  } catch (error) {
    // Only a clean absence means first launch. Anything else (unreadable,
    // oversized handled below) must not spawn an unrequested terminal.
    return { exists: (error as NodeJS.ErrnoException)?.code !== "ENOENT", entries: [] };
  }
  if (!info.isFile()) return { exists: true, entries: [] };
  if (info.size > MAX_ROSTER_FILE_BYTES) return setAside(path);
  let text: string;
  try {
    const handle = await open(path, "r");
    try {
      const current = await handle.stat();
      if (!current.isFile()) return { exists: true, entries: [] };
      if (current.size > MAX_ROSTER_FILE_BYTES) return await setAside(path);
      // Read at most one extra byte. A growing file cannot bypass the guard.
      const bytes = Buffer.alloc(current.size + 1);
      let length = 0;
      while (length < bytes.length) {
        const read = await handle.read(bytes, length, bytes.length - length, null);
        if (read.bytesRead === 0) break;
        length += read.bytesRead;
      }
      if (length > current.size) return await setAside(path);
      text = bytes.toString("utf8", 0, length);
    } finally {
      await handle.close();
    }
  } catch {
    // A present but unreadable roster must not be mistaken for first launch:
    // doing so would create and persist a terminal the user did not request.
    return { exists: true, entries: [] };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    return setAside(path);
  }
  return { exists: true, entries: parseTerminalRoster(raw) };
}

export class TerminalRosterStore {
  /** Per-roster async commit tails preserve close/open ordering off the main loop. */
  private commits = new Map<string, Promise<void>>();
  /** Last JSON payload known durable at each roster path, to skip unchanged writes. */
  private lastCommittedJson = new Map<string, string>();
  /** Latest pending snapshot per path so burst saves coalesce into one write. */
  private pendingRosters = new Map<string, TerminalRosterEntry[]>();

  constructor(private readonly host: TerminalRosterHost) {}

  entryFor(inst: RosterTerminal): TerminalRosterEntry {
    const entry: TerminalRosterEntry = { id: inst.id, type: inst.type };
    if (inst.type === "agent") entry.engine = "core";
    if (inst.type === "shell" && inst.externalCli) {
      entry.cli = inst.externalCli;
      if (inst.externalSessionId) entry.cliSession = inst.externalSessionId;
    }
    else if (inst.type === "shell" && inst.shellPath) entry.shell = inst.shellPath;
    if (inst.type === "shell" && isRosterShellCwd(inst.cwd)) entry.cwd = inst.cwd;
    if (inst.sessionId) entry.sessionId = inst.sessionId;
    if (inst.sessionFile) entry.sessionFile = inst.sessionFile;
    // The session's own last model (tracked from sidecar agent_settings /
    // agent_start). Resume restores it; without it a restart falls back to
    // the global last-used model or the provider default.
    const lastModel = this.host.usableModel(inst.model);
    if (inst.type === "agent" && lastModel) {
      entry.model = lastModel;
    }
    if (inst.type === "agent") {
      // Handoff: board tasks (assignments never survive — workers are gone)
      // and the last settled verdict. A running verify restores as untested.
      if (inst.plan.length > 0) {
        // Task text carries launch policy such as @review. Never truncate it
        // into a different assignment; use the same bounds as restoration.
        entry.plan = parseRosterPlan(inst.plan);
      }
      if (inst.verify.state !== "untested" && inst.verify.state !== "running") {
        entry.verify = { ...inst.verify };
        if (inst.verifyOutput !== null) entry.verifyOutput = inst.verifyOutput;
      }
    }
    return entry;
  }

  save(path: string, terminals: RosterTerminal[], unrestored: TerminalRosterEntry[]): void {
    const live = terminals.map((inst) => this.entryFor(inst));
    const composed = composeTerminalRoster(live, unrestored);
    this.pendingRosters.set(path, composed);
    if (this.commits.has(path)) return;
    const dir = dirname(path);
    // Local writer: same exclusive-temp + file sync + rename as
    // shared/durable-write.ts, but parent-dir fsync is sync (`syncParentDir`)
    // so roster tests can probe that sequence. Commit chaining stays here.
    const commit = (async () => {
      while (this.pendingRosters.has(path)) {
        const roster = this.pendingRosters.get(path)!;
        this.pendingRosters.delete(path);
        const entries = fitTerminalRoster(roster);
        const json = `${JSON.stringify({ terminals: entries })}\n`;
        if (this.lastCommittedJson.get(path) === json) continue;
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
        let handle: Awaited<ReturnType<typeof open>> | undefined;
        try {
          handle = await open(tmp, "wx", 0o600);
          await handle.writeFile(json, "utf8");
          await handle.sync();
          await handle.close();
          handle = undefined;
          await fsRename(tmp, path);
          syncParentDir(path);
          this.lastCommittedJson.set(path, json);
        } catch (error) {
          this.lastCommittedJson.delete(path);
          try {
            await handle?.close();
          } catch {
            /* best-effort fd cleanup */
          }
          await rm(tmp, { force: true }).catch(() => undefined);
          throw error;
        }
      }
    })();
    const settled = commit.catch((err) => {
      this.pendingRosters.delete(path);
      this.lastCommittedJson.delete(path);
      const message = (err as Error).message;
      console.warn(`[main] could not save terminal roster: ${message}`);
      this.host.rosterSaveFailed?.(message);
    });
    this.commits.set(path, settled);
    void settled.then(() => {
      if (this.commits.get(path) === settled) this.commits.delete(path);
    });
  }

  async drain(): Promise<void> {
    while (this.commits.size > 0) {
      await Promise.all(this.commits.values());
    }
  }
}
