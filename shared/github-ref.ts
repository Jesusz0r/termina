import type { GithubIntakeKind } from "./types.js";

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

/** Detect an explicit GitHub URL, `owner/repo#123`, or `#123` typed in the Omnibar. */
export function detectGithubOmnibarRef(
  query: string,
): { ref: string; label: string; kind: "issue" | "pr" | "ref"; isUrl: boolean } | null {
  const raw = query.trim();
  if (!raw) return null;

  const parsed = parseGithubRefOrUrl(raw, null);
  if (parsed.ok) {
    const prefix = parsed.hintKind === "pr"
      ? "Import GitHub PR"
      : parsed.hintKind === "issue"
        ? "Import GitHub Issue"
        : "Import GitHub";
    return {
      ref: raw,
      kind: parsed.hintKind ?? "ref",
      label: `${prefix} #${parsed.number} (${parsed.owner}/${parsed.repo})`,
      isUrl: /^https:\/\//i.test(raw),
    };
  }

  const hashMatch = /^#(\d+)$/.exec(raw);
  if (hashMatch) {
    const number = positiveIssueNumber(hashMatch[1]!);
    if (number !== null) {
      return {
        ref: `#${number}`,
        kind: "ref",
        label: `Import GitHub #${number}`,
        isUrl: false,
      };
    }
  }

  return null;
}
