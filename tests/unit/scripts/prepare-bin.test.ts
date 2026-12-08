/**
 * Packaging CLI staging (issue #261 CO/M4).
 *
 * `bin/termina` is source-controlled; a missing launcher is always a bug. The
 * CLI client bundle is a build artifact staged beside it.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { prepareBin } from "../../../scripts/prepare-resources.ts";

const roots: string[] = [];
const cwd = process.cwd();
afterEach(() => {
  process.chdir(cwd);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("prepareBin (#261 CO/M4)", () => {
  it("throws when bin/termina is missing", () => {
    const root = mkdtempSync(join(tmpdir(), "termina-prepare-bin-"));
    roots.push(root);
    process.chdir(root);
    expect(() => prepareBin(join(root, "resources"))).toThrow(/missing CLI launcher/);
  });

  it("stages the launcher and CLI client bundle into resources/bin", () => {
    const root = mkdtempSync(join(tmpdir(), "termina-prepare-bin-"));
    roots.push(root);
    mkdirSync(join(root, "bin"));
    writeFileSync(join(root, "bin", "termina"), "#!/bin/sh\necho staged\n", { mode: 0o644 });
    mkdirSync(join(root, "dist-electron"));
    writeFileSync(join(root, "dist-electron", "termina-cli.mjs"), "console.log('cli');\n");
    const resources = join(root, "resources");
    process.chdir(root);
    prepareBin(resources);
    const dest = join(resources, "bin", "termina");
    expect(existsSync(dest)).toBe(true);
    expect(readFileSync(dest, "utf8")).toContain("echo staged");
    expect(statSync(dest).mode & 0o111).not.toBe(0);
    const cliDest = join(resources, "bin", "termina-cli.mjs");
    expect(existsSync(cliDest)).toBe(true);
    expect(readFileSync(cliDest, "utf8")).toContain("console.log('cli')");
    expect(statSync(cliDest).mode & 0o777).toBe(0o644);
  });

  it("throws when the CLI client bundle is missing", () => {
    const root = mkdtempSync(join(tmpdir(), "termina-prepare-bin-"));
    roots.push(root);
    mkdirSync(join(root, "bin"));
    writeFileSync(join(root, "bin", "termina"), "#!/bin/sh\necho staged\n", { mode: 0o644 });
    process.chdir(root);
    expect(() => prepareBin(join(root, "resources"))).toThrow(/missing CLI client bundle/);
  });
});
