/**
 * GitHub intake: turn one issue or PR reference into a bounded, sanitized
 * bundle that can be sent to a terminal or imported into the Plan Board.
 *
 * Everything here is untrusted input from the network. Text is sanitized
 * (ANSI/control characters removed), bounded by UTF-8 bytes, and file paths
 * are only trusted after they resolve inside the project root and exist.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { evictOldest } from "../shared/evict-oldest.ts";
import { isRecord } from "../shared/guards.ts";
import type { GithubFetchResult, GithubIntakeBundle, GithubIntakeItem, GithubIntakeKind } from "../shared/types.ts";
import { filterAgentEnvironment } from "./agent-env.ts";
import { MAX_PLAN_TASK_TEXT, looksLikePath } from "./plan-board.ts";

export const MAX_GITHUB_BUNDLE_BYTES = 16 * 1024;
export const MAX_GITHUB_COMMENTS = 15;
export const MAX_CACHED_BUNDLES = 32;
export const MAX_EXTRACTED_ITEMS = 20;
export const GH_TOKEN_CACHE_TTL_MS = 5 * 60_000;
export const GH_TOKEN_TIMEOUT_MS = 3_000;

const MAX_PATHS_PER_ITEM = 5;
const GITHUB_API = "https://api.github.com";

export interface StoredGithubComment {
  author: string;
  body: string;
}

export interface StoredGithubReviewComment {
  author: string;
  path?: string;
  line?: number;
  body: string;
}

export interface StoredGithubBundle extends GithubIntakeBundle {
  projectId: string;
  comments: StoredGithubComment[];
  reviewComments: StoredGithubReviewComment[];
}

export interface GithubIntakeDeps {
  fetchFn: typeof fetch;
  getRemotes: (root: string) => Promise<ReadonlyArray<{ name: string; url: string }>>;
  resolveGhToken?: () => Promise<string | null>;
  pathExists: (absPath: string) => boolean;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

/** GitHub owner/repo names: letters, digits, dot, dash, underscore. */
function isGithubName(value: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(value) && value !== "." && value !== "..";
}

function positiveIssueNumber(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** Parse a GitHub remote URL into owner/repo. Strictly github.com. */
export function parseGithubRemoteUrl(url: string): { owner: string; repo: string } | null {
  const raw = url.trim();
  if (!raw) return null;

  let pathPart: string | null = null;
  const scpLike = /^(?:[A-Za-z0-9._-]+@)?github\.com:(.+)$/.exec(raw);
  if (scpLike) {
    pathPart = scpLike[1]!;
  } else {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      return null;
    }
    if (parsed.hostname.toLowerCase() !== "github.com") return null;
    if (parsed.protocol !== "https:" && parsed.protocol !== "ssh:") return null;
    pathPart = parsed.pathname;
  }

  const cleaned = pathPart
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "");
  const segments = cleaned.split("/");
  if (segments.length !== 2) return null;
  const [owner, repo] = segments;
  if (!owner || !repo || !isGithubName(owner) || !isGithubName(repo)) return null;
  return { owner, repo };
}

/** Prefer `origin`, otherwise the first remote that points at GitHub. */
export function resolveDefaultGithubRepo(
  remotes: ReadonlyArray<{ name: string; url: string }>,
): { owner: string; repo: string } | null {
  const origin = remotes.find((remote) => remote.name === "origin");
  if (origin) {
    const parsed = parseGithubRemoteUrl(origin.url);
    if (parsed) return parsed;
  }
  for (const remote of remotes) {
    const parsed = parseGithubRemoteUrl(remote.url);
    if (parsed) return parsed;
  }
  return null;
}

/**
 * Parse a GitHub issue/PR URL, `owner/repo#123`, or `#123` (which needs the
 * default repo from the project's remotes).
 */
export function parseGithubRefOrUrl(
  input: string,
  defaultRepo: { owner: string; repo: string } | null,
): { ok: true; owner: string; repo: string; number: number; hintKind?: GithubIntakeKind } | { ok: false; error: string } {
  const raw = input.trim();
  if (!raw) return { ok: false, error: "Enter a GitHub issue or PR URL, owner/repo#123, or #123" };

  const urlMatch = /^https:\/\/github\.com\/([^/?#]+)\/([^/?#]+)\/(issues|pull)\/(\d+)(?:[/?#].*)?$/i.exec(raw);
  if (urlMatch) {
    const [, owner, repo, segment, digits] = urlMatch;
    const number = positiveIssueNumber(digits!);
    if (!owner || !repo || !isGithubName(owner) || !isGithubName(repo) || number === null) {
      return { ok: false, error: "Enter a valid GitHub issue or PR URL" };
    }
    return { ok: true, owner, repo, number, hintKind: segment!.toLowerCase() === "pull" ? "pr" : "issue" };
  }

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    return { ok: false, error: "Only GitHub issue and PR URLs are supported" };
  }

  const shortRef = /^([^/#\s]+)\/([^#\s]+)#(\d+)$/.exec(raw);
  if (shortRef) {
    const [, owner, repo, digits] = shortRef;
    const number = positiveIssueNumber(digits!);
    if (!owner || !repo || !isGithubName(owner) || !isGithubName(repo) || number === null) {
      return { ok: false, error: "Enter a valid owner/repo#123 reference" };
    }
    return { ok: true, owner, repo, number };
  }

  const hashOnly = /^#?(\d+)$/.exec(raw);
  if (hashOnly) {
    if (!defaultRepo) return { ok: false, error: "Open a GitHub repository or enter owner/repo#123" };
    const number = positiveIssueNumber(hashOnly[1]!);
    if (number === null) return { ok: false, error: "Enter a positive issue or PR number" };
    return { ok: true, owner: defaultRepo.owner, repo: defaultRepo.repo, number };
  }

  return { ok: false, error: "Enter a GitHub issue or PR URL, owner/repo#123, or #123" };
}

/** Normalize newlines and strip ANSI OSC/CSI escapes plus control characters. */
export function sanitizeGithubText(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

/** One-line Plan Board text: sanitized, collapsed, trimmed, and capped. */
export function sanitizePlanTaskText(raw: string): string {
  return sanitizeGithubText(raw).replace(/[\n\t ]+/g, " ").trim().slice(0, MAX_PLAN_TASK_TEXT);
}

/** Project-relative path or null. Rejects absolute, escaping, and empty paths. */
function normalizeProjectPath(raw: string | undefined): string | null {
  const value = raw?.trim() ?? "";
  if (!value) return null;
  const slashed = value.replace(/\\/g, "/");
  if (slashed.startsWith("/") || /^[A-Za-z]:\//.test(slashed)) return null;
  const segments = slashed.split("/");
  if (segments.some((segment) => segment === "..")) return null;
  const normalized = segments.filter((segment) => segment !== "" && segment !== ".").join("/");
  if (!normalized || /[\x00-\x1f]/.test(normalized)) return null;
  return normalized;
}

/** Strip markdown punctuation around a checklist token. */
function cleanChecklistToken(token: string): string {
  return token.replace(/[`.,;:!?)"'*_]+$/g, "").replace(/^[`("'*]+/g, "");
}

/**
 * Extract path-scoped items: PR review threads first, then unchecked
 * markdown checklist lines whose tokens name existing project files.
 */
export function extractIntakeItems(opts: {
  body: string;
  reviewComments: ReadonlyArray<{ path?: string; line?: number; body: string; author?: string }>;
  projectPathExists: (rel: string) => boolean;
}): GithubIntakeItem[] {
  const items: GithubIntakeItem[] = [];

  for (const comment of opts.reviewComments) {
    if (items.length >= MAX_EXTRACTED_ITEMS) break;
    const normPath = normalizeProjectPath(comment.path);
    const validPath = normPath !== null && opts.projectPathExists(normPath);
    const paths = validPath ? [normPath] : [];
    const text = sanitizePlanTaskText(
      validPath
        ? `${normPath}${comment.line ? `:${comment.line}` : ""}: ${comment.body}`
        : comment.body,
    );
    if (!text) continue;
    items.push({
      index: items.length,
      text,
      paths,
      kind: "review-thread",
      ...(validPath ? { path: normPath, line: comment.line } : {}),
      ...(comment.author ? { author: comment.author } : {}),
    });
  }

  const checkbox = /^\s*[-*]\s+\[\s\]\s+(.+)$/gm;
  for (let match = checkbox.exec(opts.body); match; match = checkbox.exec(opts.body)) {
    if (items.length >= MAX_EXTRACTED_ITEMS) break;
    const lineBody = match[1]!.trim();
    const paths: string[] = [];
    for (const token of lineBody.split(/\s+/)) {
      const clean = cleanChecklistToken(token);
      if (!clean || !looksLikePath(clean) || !opts.projectPathExists(clean)) continue;
      if (paths.includes(clean)) continue;
      paths.push(clean);
      if (paths.length >= MAX_PATHS_PER_ITEM) break;
    }
    const text = sanitizePlanTaskText(lineBody);
    if (!text) continue;
    items.push({ index: items.length, text, paths, kind: "checklist" });
  }

  return items;
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** Cut at a complete UTF-8 code point so the result never contains U+FFFD. */
function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}

function escapeContextTag(text: string): string {
  return text.replace(/<(\/?github_context\b)/gi, "&lt;$1");
}

/**
 * Render a bundle as untrusted terminal context. The entire output (including
 * optional instruction outside the wrapper) stays within MAX_GITHUB_BUNDLE_BYTES.
 */
export function formatGithubTerminalContext(bundle: StoredGithubBundle, instruction?: string): string {
  const open = `<github_context untrusted="true" kind="${bundle.kind}" ref="${escapeContextTag(bundle.ref)}">`;
  const close = "</github_context>";
  const cleanInstruction = instruction ? sanitizeGithubText(instruction).trim() : "";
  const suffix = cleanInstruction
    ? `\n\n${truncateUtf8(escapeContextTag(cleanInstruction), Math.min(2048, MAX_GITHUB_BUNDLE_BYTES - utf8Bytes(open) - utf8Bytes(close) - 4))}`
    : "";
  const parts: string[] = [];
  parts.push(`GitHub ${bundle.kind === "pr" ? "pull request" : "issue"}: ${bundle.ref}`);
  if (bundle.title) parts.push(`Title: ${bundle.title}`);
  if (bundle.state) parts.push(`State: ${bundle.state}`);
  if (bundle.author) parts.push(`Author: ${bundle.author}`);
  if (bundle.url) parts.push(`URL: ${bundle.url}`);
  if (bundle.body) parts.push("", bundle.body);
  if (bundle.comments.length > 0) {
    parts.push("", "Issue comments:");
    for (const comment of bundle.comments) parts.push(`@${comment.author}:`, comment.body, "");
  }
  if (bundle.reviewComments.length > 0) {
    parts.push(`Review comments (${bundle.reviewComments.length}):`);
    for (const comment of bundle.reviewComments) {
      const location = comment.path ? ` on ${comment.path}${comment.line ? `:${comment.line}` : ""}` : "";
      parts.push(`@${comment.author}${location}:`, comment.body, "");
    }
  }
  if (bundle.truncated) parts.push("[Content truncated]");

  const content = escapeContextTag(parts.join("\n").trim());
  const budget = MAX_GITHUB_BUNDLE_BYTES - utf8Bytes(open) - utf8Bytes(close) - utf8Bytes(suffix) - 2;
  const bounded = truncateUtf8(content, Math.max(0, budget));
  return `${open}\n${bounded}\n${close}${suffix}`;
}

const execFileAsync = promisify(execFile);

/** Resolve a token from the host `gh` CLI without leaking the agent env. */
export function createDefaultGhTokenResolver(paths: {
  /** Only completion matters; PathLookup also returns the warmed directories. */
  warmHostPath(): Promise<unknown>;
  findOnHostPath(name: string): string | null;
  hostPathEnv(): string;
}): () => Promise<string | null> {
  return async () => {
    await paths.warmHostPath();
    const ghPath = paths.findOnHostPath("gh");
    if (!ghPath) return null;
    try {
      const { stdout } = await execFileAsync(ghPath, ["auth", "token"], {
        timeout: GH_TOKEN_TIMEOUT_MS,
        maxBuffer: 64 * 1024,
        env: { ...filterAgentEnvironment(process.env), PATH: paths.hostPathEnv() },
      });
      const token = String(stdout).trim();
      return token || null;
    } catch {
      return null;
    }
  };
}

function authorOf(record: Record<string, unknown>): string {
  const user = isRecord(record.user) ? record.user : null;
  const login = user && typeof user.login === "string" ? sanitizeGithubText(user.login).trim() : "";
  return login || "ghost";
}

export class GithubIntakeService {
  private readonly bundles = new Map<string, StoredGithubBundle>();
  private tokenCache: { token: string | null; at: number } | null = null;

  constructor(private readonly deps: GithubIntakeDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Env token first, then a TTL-bounded in-memory token from `gh`. */
  async resolveAuthToken(): Promise<string | null> {
    const env = this.deps.env ?? process.env;
    const envToken = (env.GITHUB_TOKEN || env.GH_TOKEN)?.trim();
    if (envToken) return envToken;
    const now = this.now();
    if (this.tokenCache && now - this.tokenCache.at < GH_TOKEN_CACHE_TTL_MS) return this.tokenCache.token;
    let token: string | null = null;
    try {
      token = (await this.deps.resolveGhToken?.()) ?? null;
    } catch {
      token = null;
    }
    this.tokenCache = { token, at: this.now() };
    return token;
  }

  getBundle(bundleId: string): StoredGithubBundle | null {
    return this.bundles.get(bundleId) ?? null;
  }

  clear(): void {
    this.bundles.clear();
  }

  private async fetchJsonArray(url: string, headers: Record<string, string>): Promise<Array<Record<string, unknown>>> {
    let response: Response;
    try {
      response = await this.deps.fetchFn(url, { headers });
    } catch {
      return [];
    }
    if (!response.ok) return [];
    try {
      const data: unknown = await response.json();
      return Array.isArray(data) ? data.filter(isRecord) : [];
    } catch {
      return [];
    }
  }

  async fetch(projectId: string, projectRoot: string, refOrUrl: string): Promise<GithubFetchResult> {
    const raw = refOrUrl.trim();
    let defaultRepo: { owner: string; repo: string } | null = null;
    if (/^#?\d+$/.test(raw)) {
      try {
        defaultRepo = resolveDefaultGithubRepo(await this.deps.getRemotes(projectRoot));
      } catch {
        defaultRepo = null;
      }
    }

    const parsed = parseGithubRefOrUrl(raw, defaultRepo);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    const { owner, repo, number } = parsed;

    const token = await this.resolveAuthToken();
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "Termina",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };

    const base = `${GITHUB_API}/repos/${owner}/${repo}`;
    let response: Response;
    try {
      response = await this.deps.fetchFn(`${base}/issues/${number}`, { headers });
    } catch (error) {
      const detail = error instanceof Error && error.message ? `: ${error.message}` : "";
      return { ok: false, error: `Could not reach GitHub${detail}` };
    }

    if (!response.ok) {
      if (response.status === 401 || response.status === 403 || (response.status === 404 && !token)) {
        return {
          ok: false,
          needsAuth: true,
          error: "GitHub authentication required. Run `gh auth login` or set GITHUB_TOKEN.",
        };
      }
      return { ok: false, error: `GitHub API error (${response.status})` };
    }

    let issueJson: unknown;
    try {
      issueJson = await response.json();
    } catch {
      return { ok: false, error: "GitHub returned an unreadable response." };
    }
    if (!isRecord(issueJson)) return { ok: false, error: "GitHub returned an unexpected response." };

    const kind: GithubIntakeKind = isRecord(issueJson.pull_request) ? "pr" : "issue";
    const title = sanitizeGithubText(typeof issueJson.title === "string" ? issueJson.title : "").trim();
    const state = sanitizeGithubText(typeof issueJson.state === "string" ? issueJson.state : "").trim();
    const author = authorOf(issueJson);
    const rawBody = sanitizeGithubText(typeof issueJson.body === "string" ? issueJson.body : "");
    const htmlUrl = typeof issueJson.html_url === "string" ? sanitizeGithubText(issueJson.html_url).trim() : "";
    const url = htmlUrl.startsWith("https://")
      ? htmlUrl
      : `https://github.com/${owner}/${repo}/${kind === "pr" ? "pull" : "issues"}/${number}`;
    const ref = `${owner}/${repo}#${number}`;

    const [issueCommentRecords, reviewCommentRecords] = await Promise.all([
      this.fetchJsonArray(`${base}/issues/${number}/comments?per_page=${MAX_GITHUB_COMMENTS}`, headers),
      kind === "pr"
        ? this.fetchJsonArray(`${base}/pulls/${number}/comments?per_page=${MAX_GITHUB_COMMENTS}`, headers)
        : Promise.resolve<Array<Record<string, unknown>>>([]),
    ]);

    let remaining = MAX_GITHUB_BUNDLE_BYTES;
    let truncated = false;
    const take = (text: string): string => {
      if (!text) return "";
      const size = utf8Bytes(text);
      if (size <= remaining) {
        remaining -= size;
        return text;
      }
      truncated = true;
      const cut = truncateUtf8(text, remaining);
      remaining -= utf8Bytes(cut);
      return cut;
    };

    const body = take(rawBody);

    const comments: StoredGithubComment[] = [];
    for (const record of issueCommentRecords.slice(0, MAX_GITHUB_COMMENTS)) {
      const commentBody = take(sanitizeGithubText(typeof record.body === "string" ? record.body : ""));
      if (!commentBody) continue;
      comments.push({ author: authorOf(record), body: commentBody });
    }

    const reviewComments: StoredGithubReviewComment[] = [];
    for (const record of reviewCommentRecords.slice(0, MAX_GITHUB_COMMENTS)) {
      const commentBody = take(sanitizeGithubText(typeof record.body === "string" ? record.body : ""));
      if (!commentBody) continue;
      const path = typeof record.path === "string" ? sanitizeGithubText(record.path).trim() : "";
      const lineValue = typeof record.line === "number" ? record.line : record.original_line;
      const line = typeof lineValue === "number" && Number.isSafeInteger(lineValue) && lineValue > 0 ? lineValue : undefined;
      reviewComments.push({
        author: authorOf(record),
        body: commentBody,
        ...(path ? { path } : {}),
        ...(line ? { line } : {}),
      });
    }

    if (issueCommentRecords.length >= MAX_GITHUB_COMMENTS) truncated = true;
    if (reviewCommentRecords.length >= MAX_GITHUB_COMMENTS) truncated = true;

    const projectPathExists = (rel: string): boolean => {
      const abs = resolve(projectRoot, rel);
      const relCheck = relative(projectRoot, abs);
      return !isAbsolute(relCheck) && !relCheck.startsWith("..") && this.deps.pathExists(abs);
    };

    const items = extractIntakeItems({ body, reviewComments, projectPathExists });
    const defaultAction = items.some((item) => item.paths.length > 0) ? "plan" : "terminal";

    const bundleId = randomUUID();
    const publicBundle: GithubIntakeBundle = {
      bundleId,
      kind,
      owner,
      repo,
      number,
      ref,
      url,
      title,
      state,
      author,
      body,
      commentsCount: comments.length,
      truncated,
      items,
      defaultAction,
    };
    this.bundles.set(bundleId, { ...publicBundle, projectId, comments, reviewComments });
    evictOldest(this.bundles, MAX_CACHED_BUNDLES);
    return { ok: true, bundle: publicBundle };
  }
}
