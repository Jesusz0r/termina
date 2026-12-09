/**
 * Spike/probe teardown regressions (issue #135).
 *
 * Owned children are stopped and awaited before their fixture roots are
 * removed; allocation is covered by the runner-owned teardown registry;
 * benchmark roots are removed after their processes exit. No broad pkill.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { disposeSpikeResources, settleSpikeChild, trackSpikeChild, trackSpikeFixtureRoot } from "../../../scripts/spikes/owned-fixtures.ts";

const repo = resolve(__dirname, "..", "..", "..");

afterEach(async () => {
  await disposeSpikeResources();
});

describe("spike teardown helper (#135)", () => {
  it("settles tracked children before removing tracked roots", async () => {
    const root = trackSpikeFixtureRoot(mkdtempSync(join(tmpdir(), "termina-teardown-test-")));
    mkdirSync(join(root, "nested"), { recursive: true });
    const child = trackSpikeChild(spawn("sleep", ["30"], { stdio: "ignore" }));

    await disposeSpikeResources();

    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    expect(existsSync(root)).toBe(false);
  });

  it("escalates to SIGKILL for children that ignore SIGTERM", async () => {
    const child = spawn("sh", ["-c", 'trap "" TERM; sleep 30'], { stdio: "ignore" });
    const started = Date.now();
    await settleSpikeChild(child, 100);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  });

  it("tolerates already-exited children and double disposal", async () => {
    const root = trackSpikeFixtureRoot(mkdtempSync(join(tmpdir(), "termina-teardown-test-")));
    const child = trackSpikeChild(spawn("true", [], { stdio: "ignore" }));
    await new Promise<void>((resolveClose) => child.once("close", () => resolveClose()));
    await disposeSpikeResources();
    await disposeSpikeResources();
    expect(existsSync(root)).toBe(false);
  });

  });

describe("spike teardown wiring (#135)", () => {
  
  
  
  
  it("removes the fixture root when a spike fails without a core binary", () => {
    const before = new Set(readdirSync(tmpdir()));
    const env: NodeJS.ProcessEnv = { ...process.env, TERMINA_CORE_BIN: join(tmpdir(), "termina-no-such-core-binary") };
    const result = spawnSync(process.execPath, ["--experimental-strip-types", "scripts/spike.ts", "--", "tree-delta"], {
      cwd: repo,
      encoding: "utf8",
      timeout: 180_000,
      maxBuffer: 8 * 1024 * 1024,
      env,
    });
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    expect(result.status, `expected the coreless spike to fail:\n${output}`).not.toBe(0);
    expect(output).toContain("SPIKE FAILED");
    const leaked = readdirSync(tmpdir()).filter((name) => !before.has(name) && name.startsWith("wline-tree-delta-"));
    expect(leaked).toEqual([]);
  }, 180_000);

  it("leaves no fixture root behind a passing core-free spike", () => {
    const before = new Set(readdirSync(tmpdir()));
    const result = spawnSync(process.execPath, ["--experimental-strip-types", "scripts/spike.ts", "--", "gitignore"], {
      cwd: repo,
      encoding: "utf8",
      timeout: 180_000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env },
    });
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    expect(result.status, `expected the gitignore spike to pass:\n${output}`).toBe(0);
    const leaked = readdirSync(tmpdir()).filter(
      (name) => !before.has(name) && (name.startsWith("termina-gitignore-") || name.startsWith("termina-spike-")),
    );
    expect(leaked).toEqual([]);
  }, 180_000);
});
