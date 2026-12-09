import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const pins = {
  SELT_EVENTS_DIR: "/unused/events",
  SELT_TERMINAL_ID: "term-parent",
  SELT_TRACE_DIR: "/unused/traces",
  SELT_CORE_SESSION_ID: "core-parent",
  SELT_CORE_SESSION_FILE: "/unused/session.jsonl",
  SELT_CORE_RESUME: "1",
  SELT_CORE_READ_ONLY: "1",
  SELT_HOST_PID: "123",
};

describe("agent child environment isolation", () => {
  it("core keeps its binding while children inherit no session pins", () => {
    const root = mkdtempSync(join(tmpdir(), "selt-env-"));
    try {
      const source = `await import(${JSON.stringify(pathToFileURL(resolve("agent-core/main.ts")).href)});`;
      const script = `${source}
        const { execFileSync } = await import('node:child_process');
        const keys = ${JSON.stringify(Object.keys(pins))};
        const child = execFileSync(process.execPath, ['-e', 'const keys = ' + JSON.stringify(keys) + '; console.log(JSON.stringify({pins: keys.filter(key => process.env[key] !== undefined), configurable: process.env.SELT_CORE_BIN}))'], {encoding:'utf8'});
        console.log(child.trim());`;
      const result = execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], {
        env: { ...process.env, ...pins, SELT_EVENTS_DIR: join(root, "events"), SELT_TRACE_DIR: join(root, "traces"), SELT_CORE_SESSION_FILE: join(root, "session.jsonl"), HOME: root, SELT_CORE_BIN: "/custom/core" }, encoding: "utf8",
      });
      expect(JSON.parse(result.trim())).toEqual({ pins: [], configurable: "/custom/core" });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
