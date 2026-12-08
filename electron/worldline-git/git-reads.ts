/**
 * Core git reads.
 *
 * Owns resource hashing, tracked/ignored/working/committed reads,
 * and repository location. Split from electron/worldline-git.ts (issue #38).
 */
import { coreClient } from "./core-process.js";
import { isRecord } from "../../shared/guards.js";
import { sep } from "node:path";


type GitFileChange = { relPath: string; status: "created" | "modified" | "deleted" };

type GitTreeEntry = { path: string; mode: string; size: number };

export interface GitRemote { name: string; url: string; }


/** Hash the trust-sensitive agent and project resources in the native core. */
export function trustResourceHashes(agentDir: string, projectRoot: string | null): Promise<Record<string, string>> {
  return coreClient.trustHashes(agentDir, projectRoot);
}


/** List source paths tracked by Git. */
export function gitTrackedFiles(root: string): Promise<string[]> {
  return coreClient.lsTracked(root);
}


/** List ignored, untracked candidate paths according to Git. */
export function gitIgnoredFiles(root: string): Promise<string[]> {
  return coreClient.lsIgnored(root);
}


/** Return the subset of safe relative paths that Git ignores for this repository. */
export async function gitCheckIgnored(root: string, paths: string[]): Promise<string[]> {
  if (paths.length === 0) return [];
  const res = (await coreClient.request({ op: "git-check-ignored", root, paths })) as { ignored?: unknown };
  if (!Array.isArray(res?.ignored) || res.ignored.some((p) => typeof p !== "string")) {
    throw new Error("git-check-ignored returned an invalid payload");
  }
  return res.ignored as string[];
}


/** Read working-tree changes, including staged and untracked paths. */
export function gitWorkingChanges(root: string): Promise<GitFileChange[]> {
  return coreClient.repoStatus(root);
}


/** Read committed changes between two revisions. */
export function gitCommittedChanges(root: string, from: string, to: string): Promise<GitFileChange[]> {
  return coreClient.repoDiff(root, from, to);
}


/** Recent commit subjects from HEAD, newest first. */
export async function gitRepoLog(root: string, limit = 5): Promise<string[]> {
  const res = (await coreClient.request({ op: "repo-log", root, limit })) as { subjects?: unknown };
  if (!Array.isArray(res?.subjects) || res.subjects.some((s) => typeof s !== "string")) {
    throw new Error("repo-log returned an invalid payload");
  }
  return res.subjects as string[];
}


/** Read the recursive file tree of a commit. */
export function gitCommitTree(root: string, commit: string): Promise<GitTreeEntry[]> {
  return coreClient.repoTree(root, commit);
}


/** Read one committed file, or null when it is absent. */
export function gitCommitFile(root: string, commit: string, path: string): Promise<Buffer | null> {
  return coreClient.repoFile(root, commit, path);
}


/** Stop this process's shared native core helper. */
export function disposeWorldlineGitCore(): void {
  coreClient.dispose();
}


/** True when the capture root is the Git top-level or a folder inside it. */
export function captureRootInRepo(captureRoot: string, gitTopLevel: string): boolean {
  return captureRoot === gitTopLevel || captureRoot.startsWith(gitTopLevel + sep);
}


/** Convenience: the canonical Git top-level directory of a folder. */
export async function gitTopLevel(root: string): Promise<string | null> {
  const res = (await coreClient.request({ op: "git-top-level", root })) as { root: string | null };
  return res.root;
}


/** Convenience: the canonical common Git directory of a folder. */
export async function gitCommonDir(root: string): Promise<string | null> {
  const res = (await coreClient.request({ op: "git-common-dir", root })) as { gitDir: string | null };
  return res.gitDir;
}


/** Convenience: the current HEAD oid, or null when the repo is unborn. */
export async function gitHead(root: string): Promise<string | null> {
  const res = (await coreClient.request({ op: "git-head", root })) as { head: string | null };
  return res.head;
}


/** Convenience: the current Git branch name (or short detached OID), or null outside a repo. */
export async function gitBranch(root: string): Promise<string | null> {
  const res = (await coreClient.request({ op: "git-branch", root })) as { branch?: unknown };
  if (res?.branch !== null && typeof res?.branch !== "string") {
    throw new Error("git-branch returned an invalid payload");
  }
  return res.branch;
}


/** Convenience: the object format of a repository. */
export async function gitObjectFormat(root: string): Promise<"sha1" | "sha256"> {
  const res = (await coreClient.request({ op: "git-object-format", root })) as { format: "sha1" | "sha256" };
  return res.format;
}


/** The configured remotes of a repository, origin first. */
export async function gitRemotes(root: string): Promise<GitRemote[]> {
  const res = (await coreClient.request({ op: "git-remotes", root })) as { remotes?: unknown };
  if (!Array.isArray(res?.remotes) || res.remotes.some((remote) =>
    !isRecord(remote) || typeof remote.name !== "string" || typeof remote.url !== "string")) {
    throw new Error("git-remotes returned an invalid payload");
  }
  return res.remotes as GitRemote[];
}
