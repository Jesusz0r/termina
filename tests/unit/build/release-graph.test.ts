/**
 * Release-gate graph regressions (issue #132).
 *
 * package.json owns one canonical release graph: lint, app + test typechecks, build,
 * unit tests, Rust tests, then the portable native suites — each suite
 * once, with the macOS-only layer (platform spike, sandbox-live,
 * built-Electron smoke) at the packaging layer. release.yml wires build
 * artifacts from the gate and publication after it. Required
 * artifact-dependent checks must fail, not silently pass, when their
 * prerequisite is missing.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const repo = resolve(__dirname, "..", "..", "..");

/** Count standalone `name` steps in a `&&`-chained npm script. */

describe("release graph (#132)", () => {
  
  
  
  
  
  it("fails the core-staging gate when its required binary is missing", () => {
    const source = readFileSync(join(repo, "tests/unit/build/release-core.test.ts"), "utf8");
    expect(source).not.toMatch(/skipping/);
    // Behavioral: point the target dir at an empty fixture so the binary is
    // absent, and the standalone gate must fail instead of passing.
    const emptyTarget = mkdtempSync(join(tmpdir(), "termina-no-core-target-"));
    const env: NodeJS.ProcessEnv = { ...process.env, CARGO_TARGET_DIR: emptyTarget };
    delete env.CARGO_BUILD_TARGET_DIR;
    const result = spawnSync(
      process.execPath,
      [join(repo, "node_modules/vitest/vitest.mjs"), "run", "tests/unit/build/release-core.test.ts"],
      { cwd: repo, encoding: "utf8", timeout: 180_000, maxBuffer: 8 * 1024 * 1024, env },
    );
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    expect(result.status, `expected the missing-artifact gate to fail:\n${output}`).not.toBe(0);
    expect(output).toContain("must fail when its required artifact is missing");
  });
});
