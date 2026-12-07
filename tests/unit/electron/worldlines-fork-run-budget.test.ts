import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measurePromotionTreeBytes } from "../../../electron/worldlines/promotion-journal.ts";

const managerSrc = readFileSync(new URL("../../../electron/worldlines/manager.ts", import.meta.url), "utf8");
const journalSrc = readFileSync(new URL("../../../electron/worldlines/promotion-journal.ts", import.meta.url), "utf8");
const indexSrc = readFileSync(new URL("../../../electron/worldlines/index.ts", import.meta.url), "utf8");
const uncertainSrc = readFileSync(new URL("../../../electron/worldlines/uncertain-comparison.ts", import.meta.url), "utf8");
const retainedSrc = readFileSync(new URL("../../../electron/session-retention/measure.ts", import.meta.url), "utf8");

describe("forkRun tree budget (issue #380)", () => {
  it("uses measurePromotionTreeBytes for the forkRun cap and does not spawn du", () => {
    expect(journalSrc).not.toMatch(/\bdirBytes\b/);
    expect(journalSrc).not.toMatch(/\bspawn\b/);
    expect(journalSrc).not.toMatch(/\bdu\b/);
    expect(indexSrc).not.toMatch(/\bdirBytes\b/);
    expect(managerSrc).not.toMatch(/\bdirBytes\b/);
    expect(managerSrc).toContain("measurePromotionTreeBytes(cmp.templateDir, BigInt(MAX_TEMPLATE_BYTES) + 1n)");
    expect(managerSrc).toContain('measurePromotionTreeBytes(cmp.candidates.get("A")!.dir, BigInt(MAX_CANDIDATE_BYTES) + 1n)');
  });

  it("keeps the three tree measurers as separate fail-closed owners", () => {
    expect(journalSrc).toContain("export async function measurePromotionTreeBytes");
    expect(uncertainSrc).toContain("async function measureUncertainComparisonTree");
    expect(retainedSrc).toContain("export async function measureRetainedClaimTree");
    expect(retainedSrc).toContain('from "../disk-fs.js"');
    expect(managerSrc).toContain("diskFs.lstat");
    expect(journalSrc).not.toContain("measureUncertainComparisonTree");
    expect(journalSrc).not.toContain("measureRetainedClaimTree");
  });

  it("counts an asar-named archive as one physical file", async () => {
    const root = await mkdtemp(join(tmpdir(), "termina-promo-asar-"));
    try {
      const archive = join(root, "dependency.asar");
      await writeFile(archive, Buffer.alloc(128, 7));
      const rootInfo = await lstat(root, { bigint: true });
      const archiveInfo = await lstat(archive, { bigint: true });
      expect(await measurePromotionTreeBytes(root, 1_000_000n)).toBe(rootInfo.size + archiveInfo.size);
      expect(await measurePromotionTreeBytes(root, 1n)).toBe(1n);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("sums lstat sizes, saturates at the limit, and does not follow symlinks", async () => {
    const root = await mkdtemp(join(tmpdir(), "termina-promo-tree-"));
    try {
      const tree = join(root, "tree");
      await mkdir(tree);
      const file = join(tree, "a.bin");
      await writeFile(file, Buffer.alloc(128, 7));
      const dirInfo = await lstat(tree, { bigint: true });
      const fileInfo = await lstat(file, { bigint: true });
      expect(await measurePromotionTreeBytes(tree, 1_000_000n)).toBe(dirInfo.size + fileInfo.size);
      expect(await measurePromotionTreeBytes(tree, 1n)).toBe(1n);

      const target = join(root, "outside.bin");
      await writeFile(target, Buffer.alloc(50_000, 9));
      const linked = join(root, "linked");
      await mkdir(linked);
      const link = join(linked, "out");
      await symlink(target, link);
      const linkedDir = await lstat(linked, { bigint: true });
      const linkInfo = await lstat(link, { bigint: true });
      const measuredLink = await measurePromotionTreeBytes(linked, 1_000_000n);
      expect(measuredLink).toBe(linkedDir.size + linkInfo.size);
      expect(measuredLink).toBeLessThan(50_000n);

      // CoW-cloned runtime dependency trees supplied in skipRelPaths are excluded from logical admission bytes.
      const workspace = join(root, "cow-workspace");
      await mkdir(join(workspace, "target/debug"), { recursive: true });
      await mkdir(join(workspace, "packages/app/node_modules/pkg"), { recursive: true });
      await mkdir(join(workspace, "src"), { recursive: true });
      await writeFile(join(workspace, "target/debug/app.bin"), Buffer.alloc(40_000, 1));
      await writeFile(join(workspace, "packages/app/node_modules/pkg/index.js"), Buffer.alloc(30_000, 2));
      await writeFile(join(workspace, "src/index.ts"), Buffer.alloc(1_000, 3));
      const measuredWithSkip = await measurePromotionTreeBytes(
        workspace,
        20_000n,
        new Set(["target", "packages/app/node_modules"]),
      );
      expect(measuredWithSkip).toBeLessThan(20_000n);
      expect(measuredWithSkip).toBeGreaterThanOrEqual(1_000n);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
