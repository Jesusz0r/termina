import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { request as httpRequest } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  COMPANION_PAIRING_TTL_MS,
  COMPANION_PAIR_RATE_LIMIT,
  CompanionServer,
  detectTailscaleIpv4,
  type CompanionAttentionPayload,
  type CompanionServerHandlers,
  type CompanionTerminalSummary,
} from "../../../electron/companion-server.ts";

const ASSETS_DIR = join(process.cwd(), "companion");
const servers: CompanionServer[] = [];

afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop();
});

function sampleAttention(): CompanionAttentionPayload {
  return {
    generatedAt: 1000,
    projects: [{ projectId: "p1", name: "demo", working: 0, attentionCount: 1 }],
    terminals: [
      {
        terminalId: "term-1",
        generation: 2,
        projectId: "p1",
        projectName: "demo",
        type: "agent",
        model: "anthropic/claude",
        state: "blocked",
        reason: "permission-required",
        verifyState: "untested",
        intervention: {
          requestId: "req-1",
          kind: "permission",
          since: 500,
          promptSummary: "Approve bash? npm test",
          choices: [
            { id: "0", label: "Deny", command: "/approve deny" },
            { id: "1", label: "Approve once", command: "/approve once" },
          ],
          resolvableRemotely: true,
        },
      },
    ],
  };
}

function sampleSummary(overrides: Partial<CompanionTerminalSummary> = {}): CompanionTerminalSummary {
  return {
    terminalId: "term-1",
    generation: 2,
    projectId: "p1",
    projectName: "demo",
    type: "agent",
    model: "anthropic/claude",
    state: "blocked",
    reason: "permission-required",
    intervention: sampleAttention().terminals[0]!.intervention,
    verify: { state: "untested", command: null, summary: null },
    modifiedFiles: [{ relPath: "src/app.ts", status: "modified" }],
    recentTimeline: [{ seq: 1, t: "tool", ts: 400, toolName: "edit_file", relPath: "src/app.ts" }],
    ...overrides,
  };
}

async function startCompanion(
  handlers: Partial<CompanionServerHandlers> = {},
  clock: { now: () => number } = { now: () => Date.now() },
): Promise<{ server: CompanionServer; url: string }> {
  const server = new CompanionServer({
    assetsDir: ASSETS_DIR,
    now: () => clock.now(),
    handlers: {
      getAttention: () => sampleAttention(),
      getTerminalSummary: (id) => (id === "term-1" ? sampleSummary() : null),
      resolveIntervention: async () => ({ ok: true }),
      sendPrompt: async () => ({ ok: true }),
      runVerify: async () => ({ ok: true }),
      ...handlers,
    },
  });
  servers.push(server);
  const status = await server.start({ bindMode: "loopback", port: 0 });
  return { server, url: status.url! };
}

async function httpCall(
  url: string,
  path: string,
  opts: { method?: string; origin?: string; cookie?: string; body?: string } = {},
) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>(
    (resolve, reject) => {
      const target = new URL(path, url);
      const req = httpRequest(
        target,
        {
          method: opts.method ?? "GET",
          headers: {
            ...(opts.origin ? { Origin: opts.origin } : {}),
            ...(opts.cookie ? { Cookie: opts.cookie } : {}),
            ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks).toString("utf8"),
            });
          });
        },
      );
      req.on("error", reject);
      if (opts.body !== undefined) req.write(opts.body);
      req.end();
    },
  );
}

async function pairCookie(server: CompanionServer, url: string): Promise<string> {
  const pairing = server.startPairing();
  if (!pairing.ok) throw new Error(pairing.error);
  const res = await httpCall(url, "/api/pair", {
    method: "POST",
    origin: url,
    body: JSON.stringify({ code: pairing.pairing.code }),
  });
  expect(res.status).toBe(200);
  const rawCookie = Array.isArray(res.headers["set-cookie"])
    ? res.headers["set-cookie"][0]!
    : String(res.headers["set-cookie"] ?? "");
  expect(rawCookie).toContain("HttpOnly");
  expect(rawCookie).toContain("SameSite=Strict");
  return rawCookie.split(";")[0]!;
}

describe("detectTailscaleIpv4", () => {
  it("detects 100.64.0.0/10 non-internal IPv4 and ignores loopback or private ranges", () => {
    expect(
      detectTailscaleIpv4({
        lo0: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "", internal: true, cidr: null }],
        en0: [{ address: "192.168.1.5", netmask: "255.255.255.0", family: "IPv4", mac: "", internal: false, cidr: null }],
        utun4: [{ address: "100.101.20.4", netmask: "255.255.255.255", family: "IPv4", mac: "", internal: false, cidr: null }],
      }),
    ).toBe("100.101.20.4");
    expect(
      detectTailscaleIpv4({
        en0: [{ address: "100.63.0.1", netmask: "255.255.255.0", family: "IPv4", mac: "", internal: false, cidr: null }],
      }),
    ).toBeNull();
  });
});

describe("CompanionServer security & API", () => {
  it("sets strict security headers and serves static PWA assets under 50 KiB with no innerHTML or CDN", async () => {
    const files = ["index.html", "styles.css", "app.js", "manifest.json"];
    let totalBytes = 0;
    for (const file of files) {
      const full = join(ASSETS_DIR, file);
      totalBytes += statSync(full).size;
      const content = readFileSync(full, "utf8");
      expect(content).not.toMatch(/https?:\/\//i);
      expect(content).not.toContain("innerHTML");
    }
    expect(totalBytes).toBeLessThan(50 * 1024);

    const { url } = await startCompanion();
    const res = await httpCall(url, "/");
    expect(res.status).toBe(200);
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.headers["content-security-policy"]).toBe("default-src 'self'");
  });

  it("enforces pairing TTL, single-use codes, and 5-per-5-minute rate limit", async () => {
    let now = 10_000;
    const { server, url } = await startCompanion({}, { now: () => now });
    const pairing = server.startPairing();
    expect(pairing.ok).toBe(true);
    if (!pairing.ok) return;

    // Expired pairing code fails.
    now += COMPANION_PAIRING_TTL_MS + 1;
    const expired = await httpCall(url, "/api/pair", {
      method: "POST",
      origin: url,
      body: JSON.stringify({ code: pairing.pairing.code }),
    });
    expect(expired.status).toBe(401);

    // Rate limit kicks in after 5 attempts within 5 minutes.
    for (let i = 1; i < COMPANION_PAIR_RATE_LIMIT; i++) {
      const attempt = await httpCall(url, "/api/pair", {
        method: "POST",
        origin: url,
        body: JSON.stringify({ code: "BADCODE1" }),
      });
      expect(attempt.status).toBe(401);
    }
    const limited = await httpCall(url, "/api/pair", {
      method: "POST",
      origin: url,
      body: JSON.stringify({ code: "BADCODE1" }),
    });
    expect(limited.status).toBe(429);

    // Advance past 5m window: valid code works once and is consumed.
    now += 5 * 60_000 + 1;
    const fresh = server.startPairing();
    if (!fresh.ok) throw new Error("expected pairing");
    const ok = await httpCall(url, "/api/pair", {
      method: "POST",
      origin: url,
      body: JSON.stringify({ code: fresh.pairing.code }),
    });
    expect(ok.status).toBe(200);
    const replay = await httpCall(url, "/api/pair", {
      method: "POST",
      origin: url,
      body: JSON.stringify({ code: fresh.pairing.code }),
    });
    expect(replay.status).toBe(401);
  });

  it("rejects missing or foreign Origin headers on POST and unauthenticated API calls", async () => {
    const { server, url } = await startCompanion();
    expect((await httpCall(url, "/api/attention")).status).toBe(401);
    expect((await httpCall(url, "/api/pair", { method: "POST", body: JSON.stringify({ code: "X" }) })).status).toBe(403);
    expect(
      (
        await httpCall(url, "/api/pair", {
          method: "POST",
          origin: "https://evil.example",
          body: JSON.stringify({ code: "X" }),
        })
      ).status,
    ).toBe(403);

    const cookie = await pairCookie(server, url);
    expect((await httpCall(url, "/api/attention", { cookie })).status).toBe(200);
    expect(
      (
        await httpCall(url, "/api/terminals/term-1/verify", {
          method: "POST",
          origin: "https://evil.example",
          cookie,
          body: "{}",
        })
      ).status,
    ).toBe(403);
  });

  it("revokes all active sessions immediately and closes live SSE streams", async () => {
    const { server, url } = await startCompanion();
    const cookie = await pairCookie(server, url);

    const sseClosed = new Promise<void>((resolve) => {
      const target = new URL("/api/events", url);
      const req = httpRequest(target, { headers: { Cookie: cookie } }, (res) => {
        expect(res.statusCode).toBe(200);
        res.once("data", () => {
          expect(server.revokeAllSessions()).toBe(1);
        });
        res.once("end", () => resolve());
      });
      req.end();
    });
    await sseClosed;

    expect((await httpCall(url, "/api/attention", { cookie })).status).toBe(401);
  });

  it("forwards intervention resolution errors (403/409) and returns secret-free terminal summaries", async () => {
    const resolveIntervention = vi.fn(async ({ requestId }: { requestId: string }) =>
      requestId === "stale-req"
        ? ({ ok: false, status: 409, error: "Request is no longer active" } as const)
        : ({ ok: false, status: 403, error: "Reopen desktop window" } as const),
    );
    const { server, url } = await startCompanion({ resolveIntervention });
    const cookie = await pairCookie(server, url);

    const summary = await httpCall(url, "/api/terminals/term-1/summary", { cookie });
    expect(summary.status).toBe(200);
    expect(summary.body).not.toContain("sessionFile");
    expect(summary.body).not.toContain("eventsDir");
    expect(summary.body).not.toContain("cli-control");

    const stale = await httpCall(url, "/api/interventions/stale-req/resolve", {
      method: "POST",
      origin: url,
      cookie,
      body: JSON.stringify({ terminalId: "term-1", generation: 2, command: "/approve once" }),
    });
    expect(stale.status).toBe(409);

    const closedWindow = await httpCall(url, "/api/interventions/req-1/resolve", {
      method: "POST",
      origin: url,
      cookie,
      body: JSON.stringify({ terminalId: "term-1", generation: 2, command: "/approve once" }),
    });
    expect(closedWindow.status).toBe(403);
  });
});
