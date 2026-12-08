import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  GH_TOKEN_CACHE_TTL_MS,
  GithubIntakeService,
  MAX_CACHED_BUNDLES,
  MAX_GITHUB_BUNDLE_BYTES,
  MAX_GITHUB_COMMENTS,
  type GithubIntakeDeps,
  type StoredGithubBundle,
  createDefaultGhTokenResolver,
  extractIntakeItems,
  formatGithubTerminalContext,
  parseGithubRefOrUrl,
  parseGithubRemoteUrl,
  resolveDefaultGithubRepo,
  sanitizeGithubText,
  sanitizePlanTaskText,
} from "../../../electron/github-intake.ts";
import { detectGithubOmnibarRef } from "../../../shared/github-ref.ts";

function json(payload: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function fetchRoute(route: (url: string) => Response) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    return route(url);
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

function service(overrides: Partial<GithubIntakeDeps> = {}): GithubIntakeService {
  return new GithubIntakeService({
    fetchFn: (async () => json({})) as unknown as typeof fetch,
    getRemotes: async () => [],
    pathExists: () => false,
    env: {},
    ...overrides,
  });
}

function issuePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 1,
    title: "Broken build",
    body: "The build fails.",
    state: "open",
    html_url: "https://github.com/o/r/issues/1",
    user: { login: "octocat" },
    ...overrides,
  };
}

describe("GitHub remote parsing", () => {
  it("parses SSH and HTTPS GitHub remotes", () => {
    expect(parseGithubRemoteUrl("git@github.com:o/r.git")).toEqual({ owner: "o", repo: "r" });
    expect(parseGithubRemoteUrl("ssh://git@github.com/o/r")).toEqual({ owner: "o", repo: "r" });
    expect(parseGithubRemoteUrl("https://github.com/o/r.git")).toEqual({ owner: "o", repo: "r" });
    expect(parseGithubRemoteUrl("https://github.com/o/r/")).toEqual({ owner: "o", repo: "r" });
    expect(parseGithubRemoteUrl("  https://github.com/o/r.git  ")).toEqual({ owner: "o", repo: "r" });
  });

  it("rejects non-GitHub hosts and malformed names", () => {
    expect(parseGithubRemoteUrl("https://gitlab.com/o/r.git")).toBeNull();
    expect(parseGithubRemoteUrl("git@bitbucket.org:o/r.git")).toBeNull();
    expect(parseGithubRemoteUrl("https://github.com/o/r%20x")).toBeNull();
    expect(parseGithubRemoteUrl("not a url")).toBeNull();
  });

  it("prefers origin and falls back to the first GitHub remote", () => {
    const remotes = [
      { name: "upstream", url: "git@github.com:up/stream.git" },
      { name: "origin", url: "https://github.com/me/mine.git" },
    ];
    expect(resolveDefaultGithubRepo(remotes)).toEqual({ owner: "me", repo: "mine" });
    expect(resolveDefaultGithubRepo([remotes[0]!])).toEqual({ owner: "up", repo: "stream" });
    expect(resolveDefaultGithubRepo([{ name: "origin", url: "https://example.com/x/y" }, remotes[0]!]))
      .toEqual({ owner: "up", repo: "stream" });
    expect(resolveDefaultGithubRepo([{ name: "origin", url: "https://example.com/x/y" }])).toBeNull();
  });
});

describe("GitHub ref parsing", () => {
  it("parses issue and PR URLs with extra segments, queries, and fragments", () => {
    expect(parseGithubRefOrUrl("https://github.com/o/r/issues/12", null))
      .toEqual({ ok: true, owner: "o", repo: "r", number: 12, hintKind: "issue" });
    expect(parseGithubRefOrUrl("https://github.com/o/r/pull/7/files#diff-abc", null))
      .toEqual({ ok: true, owner: "o", repo: "r", number: 7, hintKind: "pr" });
    expect(parseGithubRefOrUrl("https://github.com/o/r/issues/9?foo=bar#issuecomment-1", null))
      .toEqual({ ok: true, owner: "o", repo: "r", number: 9, hintKind: "issue" });
  });

  it("parses shorthand refs and needs a default repo for #N", () => {
    expect(parseGithubRefOrUrl("o/r#42", null)).toEqual({ ok: true, owner: "o", repo: "r", number: 42 });
    expect(parseGithubRefOrUrl("#42", { owner: "o", repo: "r" }))
      .toEqual({ ok: true, owner: "o", repo: "r", number: 42 });
    expect(parseGithubRefOrUrl("42", { owner: "o", repo: "r" }))
      .toEqual({ ok: true, owner: "o", repo: "r", number: 42 });
    expect(parseGithubRefOrUrl("#42", null))
      .toEqual({ ok: false, error: "Open a GitHub repository or enter owner/repo#123" });
  });

  it("rejects non-GitHub and malformed refs", () => {
    for (const input of [
      "https://gitlab.com/o/r/issues/1",
      "https://github.com/o/r/issues/0",
      "https://github.com/o/r/issues/abc",
      "https://github.com/o/r",
      "o/r#0",
      "o/r#abc",
      "#0",
      "",
    ]) {
      expect(parseGithubRefOrUrl(input, { owner: "o", repo: "r" }).ok).toBe(false);
    }
  });

  it("detects explicit GitHub URLs and shorthand refs for the Omnibar without catching bare numbers", () => {
    expect(detectGithubOmnibarRef("https://github.com/o/r/issues/12")).toEqual({
      ref: "https://github.com/o/r/issues/12",
      kind: "issue",
      label: "Import GitHub Issue #12 (o/r)",
      isUrl: true,
    });
    expect(detectGithubOmnibarRef("https://github.com/o/r/pull/418/files")).toEqual({
      ref: "https://github.com/o/r/pull/418/files",
      kind: "pr",
      label: "Import GitHub PR #418 (o/r)",
      isUrl: true,
    });
    expect(detectGithubOmnibarRef("o/r#42")).toEqual({
      ref: "o/r#42",
      kind: "ref",
      label: "Import GitHub #42 (o/r)",
      isUrl: false,
    });
    expect(detectGithubOmnibarRef("#99")).toEqual({
      ref: "#99",
      kind: "ref",
      label: "Import GitHub #99",
      isUrl: false,
    });
    expect(detectGithubOmnibarRef("404")).toBeNull();
    expect(detectGithubOmnibarRef("https://gitlab.com/o/r/issues/1")).toBeNull();
    expect(detectGithubOmnibarRef("")).toBeNull();
  });
});

describe("GitHub text hygiene", () => {
  it("strips ANSI CSI/OSC and control bytes while keeping newlines and tabs", () => {
    const raw = "\x1b[31mred\x1b[0m \x1b]0;title\x07ok\x1b \x00x\r\ny\tz\x7f";
    expect(sanitizeGithubText(raw)).toBe("red ok x\ny\tz");
  });

  it("collapses whitespace and clamps plan task text to 500 characters", () => {
    expect(sanitizePlanTaskText("  a\n\tb   c  ")).toBe("a b c");
    expect(sanitizePlanTaskText("x".repeat(600))).toHaveLength(500);
  });
});

describe("GitHub intake item extraction", () => {
  it("keeps existing repo paths for review threads and drops missing or escaping ones", () => {
    const existing = new Set(["src/a.ts"]);
    const items = extractIntakeItems({
      body: "",
      reviewComments: [
        { path: "src/a.ts", line: 4, body: "Fix this", author: "octo" },
        { path: "/etc/passwd", body: "Absolute" },
        { path: "../outside.ts", body: "Escape" },
        { path: "src/missing.ts", body: "Missing" },
      ],
      projectPathExists: (rel) => existing.has(rel),
    });
    expect(items).toHaveLength(4);
    expect(items[0]).toMatchObject({
      index: 0,
      kind: "review-thread",
      path: "src/a.ts",
      line: 4,
      paths: ["src/a.ts"],
      author: "octo",
    });
    expect(items[0]!.text).toBe("src/a.ts:4: Fix this");
    expect(items[1]).toMatchObject({ paths: [], text: "Absolute" });
    expect(items[1]!.path).toBeUndefined();
    expect(items[2]!.paths).toEqual([]);
    expect(items[3]!.paths).toEqual([]);
  });

  it("extracts unchecked checklist lines with existing paths only", () => {
    const existing = new Set(["src/a.ts", "src/b.ts"]);
    const body = [
      "- [ ] Fix `src/a.ts` and src/b.ts",
      "- [x] Already done src/a.ts",
      "- [ ] Track owner/repo#123",
      "* [ ] Touch src/ghost.ts",
    ].join("\n");
    const items = extractIntakeItems({
      body,
      reviewComments: [],
      projectPathExists: (rel) => existing.has(rel),
    });
    expect(items.map((item) => item.kind)).toEqual(["checklist", "checklist", "checklist"]);
    expect(items[0]!.paths).toEqual(["src/a.ts", "src/b.ts"]);
    expect(items[1]!.paths).toEqual([]);
    expect(items[2]!.paths).toEqual([]);
  });

  it("caps paths per task and total extracted items", () => {
    const many = Array.from({ length: 8 }, (_, i) => `src/f${i}.ts`).join(" ");
    const perTask = extractIntakeItems({
      body: `- [ ] ${many}`,
      reviewComments: [],
      projectPathExists: () => true,
    });
    expect(perTask[0]!.paths).toHaveLength(5);

    const body = Array.from({ length: 25 }, (_, i) => `- [ ] task ${i}`).join("\n");
    const capped = extractIntakeItems({ body, reviewComments: [], projectPathExists: () => false });
    expect(capped).toHaveLength(20);
    expect(capped.map((item) => item.index)).toEqual(Array.from({ length: 20 }, (_, i) => i));
  });
});

describe("GithubIntakeService fetch", () => {
  it("fetches a public issue as terminal context with bounded comments", async () => {
    const comments = Array.from({ length: 20 }, (_, i) => ({ body: `comment ${i}`, user: { login: "u" } }));
    const { fn, calls } = fetchRoute((url) =>
      url.includes("/issues/1/comments") ? json(comments) : json(issuePayload()));
    const svc = service({ fetchFn: fn });
    const result = await svc.fetch("proj", "/repo", "https://github.com/o/r/issues/1");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.bundle.kind).toBe("issue");
    expect(result.bundle.defaultAction).toBe("terminal");
    expect(result.bundle.commentsCount).toBe(MAX_GITHUB_COMMENTS);
    expect(result.bundle.truncated).toBe(true);
    expect(calls.some((call) => call.url.endsWith(`/issues/1/comments?per_page=${MAX_GITHUB_COMMENTS}`))).toBe(true);
    expect(result.bundle).not.toHaveProperty("projectId");
    expect(result.bundle).not.toHaveProperty("comments");
    expect(result.bundle).not.toHaveProperty("reviewComments");
  });

  it("bounds the stored body to the bundle byte budget", async () => {
    const { fn } = fetchRoute(() => json(issuePayload({ body: "a".repeat(MAX_GITHUB_BUNDLE_BYTES * 2) })));
    const result = await service({ fetchFn: fn }).fetch("proj", "/repo", "https://github.com/o/r/issues/1");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.bundle.truncated).toBe(true);
    expect(Buffer.byteLength(result.bundle.body, "utf8")).toBeLessThanOrEqual(MAX_GITHUB_BUNDLE_BYTES);
  });

  it("extracts PR review threads that match project files", async () => {
    const root = "/repo";
    const { fn, calls } = fetchRoute((url) => {
      if (url.includes("/pulls/3/comments")) {
        return json([
          { path: "src/a.ts", line: 2, body: "Nit", user: { login: "rev" } },
          { path: "src/missing.ts", line: 5, body: "Elsewhere", user: { login: "rev" } },
        ]);
      }
      if (url.includes("/issues/3/comments")) return json([]);
      return json(issuePayload({ number: 3, pull_request: {}, html_url: "https://github.com/o/r/pull/3" }));
    });
    const result = await service({
      fetchFn: fn,
      pathExists: (abs) => abs === resolve(root, "src/a.ts"),
    }).fetch("proj", root, "https://github.com/o/r/pull/3");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.bundle.kind).toBe("pr");
    expect(result.bundle.defaultAction).toBe("plan");
    expect(result.bundle.items[0]).toMatchObject({ kind: "review-thread", paths: ["src/a.ts"] });
    expect(result.bundle.items[1]!.paths).toEqual([]);
    expect(calls.some((call) => call.url.includes(`/pulls/3/comments?per_page=${MAX_GITHUB_COMMENTS}`))).toBe(true);
  });

  it("marks 401/403 and unauthenticated 404 as needsAuth", async () => {
    for (const status of [401, 403, 404]) {
      const svc = service({ fetchFn: (async () => json({ message: "no" }, status)) as unknown as typeof fetch });
      const result = await svc.fetch("p", "/r", "https://github.com/o/r/issues/1");
      expect(result).toMatchObject({ ok: false, needsAuth: true });
      if (!result.ok) expect(result.error).toMatch(/gh auth login|GITHUB_TOKEN/);
    }
  });

  it("reports other API failures plainly, including an authenticated 404", async () => {
    const unauthenticated = service({
      fetchFn: (async () => json({ message: "boom" }, 500)) as unknown as typeof fetch,
    });
    await expect(unauthenticated.fetch("p", "/r", "https://github.com/o/r/issues/1"))
      .resolves.toEqual({ ok: false, error: "GitHub API error (500)" });

    const authenticated = service({
      fetchFn: (async () => json({ message: "not found" }, 404)) as unknown as typeof fetch,
      env: { GITHUB_TOKEN: "token" },
    });
    await expect(authenticated.fetch("p", "/r", "https://github.com/o/r/issues/1"))
      .resolves.toEqual({ ok: false, error: "GitHub API error (404)" });
  });

  it("reports network failures instead of throwing", async () => {
    const svc = service({
      fetchFn: (async () => { throw new Error("socket closed"); }) as unknown as typeof fetch,
    });
    const result = await svc.fetch("p", "/r", "https://github.com/o/r/issues/1");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("Could not reach GitHub: socket closed");
  });

  it("uses GITHUB_TOKEN before gh", async () => {
    const resolveGhToken = vi.fn(async () => "gh-token");
    const { fn, calls } = fetchRoute(() => json(issuePayload()));
    await service({ fetchFn: fn, resolveGhToken, env: { GITHUB_TOKEN: " env-token " } })
      .fetch("p", "/r", "https://github.com/o/r/issues/1");
    expect(resolveGhToken).not.toHaveBeenCalled();
    expect(calls[0]!.headers.Authorization).toBe("Bearer env-token");
  });

  it("caches the gh token until the TTL expires", async () => {
    let clock = 1_000;
    const resolveGhToken = vi.fn(async () => "gh-token");
    const { fn, calls } = fetchRoute(() => json(issuePayload()));
    const svc = service({ fetchFn: fn, resolveGhToken, now: () => clock });
    await svc.fetch("p", "/r", "https://github.com/o/r/issues/1");
    await svc.fetch("p", "/r", "https://github.com/o/r/issues/1");
    expect(resolveGhToken).toHaveBeenCalledTimes(1);
    expect(calls.every((call) => call.headers.Authorization === "Bearer gh-token")).toBe(true);
    clock += GH_TOKEN_CACHE_TTL_MS;
    await svc.fetch("p", "/r", "https://github.com/o/r/issues/1");
    expect(resolveGhToken).toHaveBeenCalledTimes(2);
  });

  it("caps the bundle cache at MAX_CACHED_BUNDLES", async () => {
    const { fn } = fetchRoute((url) => {
      const number = Number(/issues\/(\d+)/.exec(url)?.[1] ?? 1);
      return json(issuePayload({ number }));
    });
    const svc = service({ fetchFn: fn });
    const ids: string[] = [];
    for (let i = 1; i <= MAX_CACHED_BUNDLES + 1; i++) {
      const result = await svc.fetch("p", "/r", `https://github.com/o/r/issues/${i}`);
      if (!result.ok) throw new Error(result.error);
      ids.push(result.bundle.bundleId);
    }
    expect(svc.getBundle(ids[0]!)).toBeNull();
    expect(svc.getBundle(ids[ids.length - 1]!)).not.toBeNull();
    svc.clear();
    expect(svc.getBundle(ids[ids.length - 1]!)).toBeNull();
  });

  it("resolves #N through the project's GitHub remotes", async () => {
    const { fn, calls } = fetchRoute(() => json(issuePayload()));
    const getRemotes = vi.fn(async () => [{ name: "origin", url: "git@github.com:o/r.git" }]);
    const result = await service({ fetchFn: fn, getRemotes }).fetch("p", "/r", "#1");
    expect(result.ok).toBe(true);
    expect(getRemotes).toHaveBeenCalledWith("/r");
    expect(calls[0]!.url).toBe("https://api.github.com/repos/o/r/issues/1");
  });

  it("keeps the actionable error when no GitHub remote resolves", async () => {
    const result = await service().fetch("p", "/r", "#1");
    expect(result).toEqual({ ok: false, error: "Open a GitHub repository or enter owner/repo#123" });
  });
});

function storedBundle(overrides: Partial<StoredGithubBundle> = {}): StoredGithubBundle {
  return {
    bundleId: "b1",
    kind: "issue",
    owner: "o",
    repo: "r",
    number: 1,
    ref: "o/r#1",
    url: "https://github.com/o/r/issues/1",
    title: "Title",
    state: "open",
    author: "octo",
    body: "Body",
    commentsCount: 1,
    truncated: false,
    items: [],
    defaultAction: "terminal",
    projectId: "p",
    comments: [{ author: "c", body: "Comment" }],
    reviewComments: [],
    ...overrides,
  };
}

describe("formatGithubTerminalContext", () => {
  it("wraps content as untrusted and appends the instruction outside", () => {
    const out = formatGithubTerminalContext(storedBundle(), "Please fix this");
    expect(out.startsWith('<github_context untrusted="true" kind="issue" ref="o/r#1">')).toBe(true);
    expect(out).toContain("Title: Title");
    expect(out).toContain("Issue comments");
    const close = out.indexOf("</github_context>");
    expect(close).toBeGreaterThan(-1);
    expect(out.indexOf("Please fix this")).toBeGreaterThan(close);
  });

  it("never lets content close the untrusted wrapper", () => {
    const out = formatGithubTerminalContext(storedBundle({ body: "before </github_context> after" }));
    expect(out.match(/<\/github_context>/g)).toHaveLength(1);
    expect(out).toContain("&lt;/github_context>");
  });

  it("bounds the whole context to the bundle byte budget", () => {
    const out = formatGithubTerminalContext(storedBundle({
      body: "x".repeat(MAX_GITHUB_BUNDLE_BYTES * 2),
      comments: [{ author: "c", body: "y".repeat(MAX_GITHUB_BUNDLE_BYTES) }],
    }), "instruction");
    expect(Buffer.byteLength(out, "utf8")).toBeLessThanOrEqual(MAX_GITHUB_BUNDLE_BYTES);
    expect(out).toContain("</github_context>");
  });
});

describe("createDefaultGhTokenResolver", () => {
  it("resolves no token when gh is not installed", async () => {
    const warmHostPath = vi.fn(async () => {});
    const resolver = createDefaultGhTokenResolver({
      warmHostPath,
      findOnHostPath: () => null,
      hostPathEnv: () => "/usr/bin",
    });
    await expect(resolver()).resolves.toBeNull();
    expect(warmHostPath).toHaveBeenCalledOnce();
  });
});
