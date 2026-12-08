/**
 * Lightweight Remote Companion: opt-in loopback/Tailscale HTTP + SSE server.
 *
 * Security invariants:
 * - Opt-in (`companionEnabled: false` by default). Binds `127.0.0.1` on
 *   loopback, or the detected Tailscale CGNAT IPv4 (`100.64.0.0/10`) with
 *   explicit fallback to `127.0.0.1`.
 * - Single-use 2-minute pairing codes rate-limited to 5 attempts per 5 minutes.
 * - 256-bit random session tokens kept only in process memory (never disk or
 *   Keychain), sent via `HttpOnly; SameSite=Strict` cookies and verified with
 *   `crypto.timingSafeEqual`.
 * - Strict `Origin` validation on all `POST` requests, `X-Frame-Options: DENY`,
 *   and `Content-Security-Policy: default-src 'self'`.
 * - Never reads raw PTY output, sidecar paths, leases, or source files.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { join } from "node:path";
import { evictOldest } from "../shared/evict-oldest.ts";
import { isRecord } from "../shared/guards.ts";
import type {
  AgentActivityReason,
  AgentActivityState,
  AgentIntervention,
  CompanionBindMode,
  CompanionPairingInfo,
  CompanionStatus,
  ExternalCli,
  VerifyState,
} from "../shared/types.ts";

export const COMPANION_PAIRING_TTL_MS = 2 * 60_000;
export const COMPANION_PAIR_RATE_WINDOW_MS = 5 * 60_000;
export const COMPANION_PAIR_RATE_LIMIT = 5;
export const COMPANION_MAX_SESSIONS = 32;
export const COMPANION_MAX_BODY_BYTES = 16 * 1024;
export const COMPANION_MAX_PROMPT_CHARS = 8 * 1024;

const COOKIE_NAME = "termina_companion";
const PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const STATIC_ASSETS: Record<string, { file: string; contentType: string }> = {
  "/": { file: "index.html", contentType: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", contentType: "text/html; charset=utf-8" },
  "/styles.css": { file: "styles.css", contentType: "text/css; charset=utf-8" },
  "/app.js": { file: "app.js", contentType: "application/javascript; charset=utf-8" },
  "/manifest.json": { file: "manifest.json", contentType: "application/manifest+json; charset=utf-8" },
};

export interface CompanionTerminalBrief {
  terminalId: string;
  generation: number;
  projectId: string;
  projectName: string;
  type: "agent" | "shell";
  externalCli?: ExternalCli;
  model: string | null;
  state: AgentActivityState;
  reason: AgentActivityReason | null;
  verifyState: VerifyState;
  intervention: AgentIntervention | null;
}

export interface CompanionAttentionPayload {
  generatedAt: number;
  projects: Array<{
    projectId: string;
    name: string;
    working: number;
    attentionCount: number;
  }>;
  terminals: CompanionTerminalBrief[];
}

export interface CompanionTimelineStep {
  seq: number;
  t: "agent_start" | "agent_settled" | "tool" | "change";
  ts: number;
  toolName?: string;
  relPath?: string;
  status?: "created" | "modified";
}

export interface CompanionTerminalSummary {
  terminalId: string;
  generation: number;
  projectId: string;
  projectName: string;
  type: "agent" | "shell";
  externalCli?: ExternalCli;
  model: string | null;
  state: AgentActivityState;
  reason: AgentActivityReason | null;
  intervention: AgentIntervention | null;
  verify: {
    state: VerifyState;
    command: string | null;
    summary: string | null;
  };
  modifiedFiles: Array<{ relPath: string; status: "created" | "modified" }>;
  recentTimeline: CompanionTimelineStep[];
}

export type CompanionActionResult =
  | { ok: true }
  | { ok: false; status: 400 | 403 | 404 | 409; error: string };

export interface CompanionServerHandlers {
  getAttention(): CompanionAttentionPayload;
  getTerminalSummary(terminalId: string): CompanionTerminalSummary | null;
  resolveIntervention(input: {
    requestId: string;
    terminalId: string;
    generation: number;
    command: string;
  }): Promise<CompanionActionResult>;
  sendPrompt(input: {
    terminalId: string;
    generation: number;
    text: string;
  }): Promise<CompanionActionResult>;
  runVerify(input: { terminalId: string }): Promise<CompanionActionResult>;
}

/** Detect an active IPv4 address in the Tailscale CGNAT range (`100.64.0.0/10`). */
export function detectTailscaleIpv4(
  ifaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): string | null {
  for (const list of Object.values(ifaces)) {
    if (!list) continue;
    for (const info of list) {
      if (info.family !== "IPv4" || info.internal) continue;
      const parts = info.address.split(".").map(Number);
      if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) continue;
      if (parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127) {
        return info.address;
      }
    }
  }
  return null;
}

function generatePairingCode(length = 8): string {
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += PAIRING_ALPHABET[bytes[i]! % PAIRING_ALPHABET.length];
  }
  return out;
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const chunk of header.split(";")) {
    const cut = chunk.indexOf("=");
    if (cut <= 0) continue;
    const name = chunk.slice(0, cut).trim();
    const value = chunk.slice(cut + 1).trim();
    if (name && value) out[name] = value;
  }
  return out;
}

function constantTimeMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export class CompanionServer {
  private server: Server | null = null;
  private bindMode: CompanionBindMode = "loopback";
  private host = "127.0.0.1";
  private port = 0;
  private note: string | undefined;
  private readonly sessions = new Map<string, number>();
  private readonly sseClients = new Set<ServerResponse>();
  private readonly pairAttempts: number[] = [];
  private activePairing: CompanionPairingInfo | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private notifyTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly options: {
      handlers: CompanionServerHandlers;
      assetsDir: string;
      now?: () => number;
      networkInterfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
    },
  ) {}

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private baseUrl(): string | null {
    if (!this.server) return null;
    const displayHost = this.host === "127.0.0.1" ? "127.0.0.1" : this.host;
    return `http://${displayHost}:${this.port}`;
  }

  status(enabled = Boolean(this.server)): CompanionStatus {
    const activePairing = this.activePairing && this.activePairing.expiresAt > this.now()
      ? { ...this.activePairing }
      : null;
    if (!activePairing) this.activePairing = null;
    return {
      enabled,
      running: this.server !== null,
      bindMode: this.bindMode,
      port: this.port,
      url: this.baseUrl(),
      activeSessions: this.sessions.size,
      activePairing,
      ...(this.note ? { note: this.note } : {}),
    };
  }

  async start(opts: { bindMode: CompanionBindMode; port: number }): Promise<CompanionStatus> {
    if (this.server) await this.stop();
    this.bindMode = opts.bindMode;
    this.note = undefined;

    let host = "127.0.0.1";
    if (opts.bindMode === "tailscale") {
      const ts = detectTailscaleIpv4(this.options.networkInterfaces?.());
      if (ts) {
        host = ts;
      } else {
        this.note = "Tailscale IPv4 interface not detected; bound to 127.0.0.1 (use `tailscale serve`).";
      }
    }

    const server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      const fail = (err: Error): void => reject(err);
      server.once("error", fail);
      server.listen(opts.port, host, () => {
        server.removeListener("error", fail);
        resolve();
      });
    });

    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("Companion server did not bind a TCP port");
    }

    this.server = server;
    this.host = host;
    this.port = address.port;
    this.keepaliveTimer = setInterval(() => {
      for (const client of this.sseClients) {
        if (!client.writableEnded) client.write(": keepalive\n\n");
      }
    }, 25_000);
    return this.status(true);
  }

  async stop(): Promise<void> {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    if (this.notifyTimer) {
      clearTimeout(this.notifyTimer);
      this.notifyTimer = null;
    }
    this.revokeAllSessions();
    const server = this.server;
    this.server = null;
    this.port = 0;
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  startPairing(): { ok: true; pairing: CompanionPairingInfo } | { ok: false; error: string } {
    const url = this.baseUrl();
    if (!url) return { ok: false, error: "Enable Remote Companion before pairing." };
    const code = generatePairingCode();
    const expiresAt = this.now() + COMPANION_PAIRING_TTL_MS;
    this.activePairing = { code, expiresAt, url };
    return { ok: true, pairing: { ...this.activePairing } };
  }

  /** Immediately invalidate every active session and terminate open SSE streams. */
  revokeAllSessions(): number {
    const revoked = this.sessions.size;
    this.sessions.clear();
    this.activePairing = null;
    for (const client of this.sseClients) {
      if (!client.destroyed) client.end();
    }
    this.sseClients.clear();
    return revoked;
  }

  /** Push updated attention snapshot to all open authenticated SSE clients. */
  notifyChange(): void {
    if (!this.server || this.sseClients.size === 0) return;
    if (this.notifyTimer) return;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null;
      this.broadcastAttention();
    }, 25);
  }

  private broadcastAttention(): void {
    if (this.sseClients.size === 0) return;
    const payload = JSON.stringify(this.options.handlers.getAttention());
    const frame = `event: attention\ndata: ${payload}\n\n`;
    for (const client of [...this.sseClients]) {
      if (client.destroyed || client.writableEnded) {
        this.sseClients.delete(client);
        continue;
      }
      client.write(frame);
    }
  }

  private applySecurityHeaders(res: ServerResponse, isApi: boolean): void {
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Content-Security-Policy", "default-src 'self'");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (isApi) res.setHeader("Cache-Control", "no-store");
  }

  private sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
    this.applySecurityHeaders(res, true);
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    if (extraHeaders) {
      for (const [key, value] of Object.entries(extraHeaders)) res.setHeader(key, value);
    }
    res.end(`${JSON.stringify(body)}\n`);
  }

  private isAllowedOrigin(origin: string | undefined): boolean {
    if (!origin) return false;
    if (this.host === "127.0.0.1") {
      return origin === `http://127.0.0.1:${this.port}` || origin === `http://localhost:${this.port}`;
    }
    return origin === `http://${this.host}:${this.port}`;
  }

  private sessionFromRequest(req: IncomingMessage): string | null {
    const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
    if (!token) return null;
    for (const active of this.sessions.keys()) {
      if (constantTimeMatch(active, token)) return active;
    }
    return null;
  }

  private async readJsonBody(req: IncomingMessage): Promise<
    | { ok: true; value: Record<string, unknown> }
    | { ok: false; status: 400 | 413; error: string }
  > {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > COMPANION_MAX_BODY_BYTES) {
        return { ok: false, status: 413, error: "Request body too large" };
      }
      chunks.push(buf);
    }
    let parsed: unknown;
    try {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      parsed = raw ? JSON.parse(raw) : {};
    } catch {
      return { ok: false, status: 400, error: "Invalid JSON body" };
    }
    if (!isRecord(parsed)) return { ok: false, status: 400, error: "Expected JSON object" };
    return { ok: true, value: parsed };
  }

  private handlePairAttempt(body: Record<string, unknown>, res: ServerResponse): void {
    const now = this.now();
    while (this.pairAttempts.length > 0 && now - this.pairAttempts[0]! >= COMPANION_PAIR_RATE_WINDOW_MS) {
      this.pairAttempts.shift();
    }
    if (this.pairAttempts.length >= COMPANION_PAIR_RATE_LIMIT) {
      this.sendJson(res, 429, { error: "Too many pairing attempts. Wait 5 minutes." });
      return;
    }
    this.pairAttempts.push(now);

    const pairing = this.activePairing;
    if (!pairing || pairing.expiresAt <= now) {
      this.activePairing = null;
      this.sendJson(res, 401, { error: "No active pairing code. Start pairing from Settings." });
      return;
    }

    const code = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
    if (!code || !constantTimeMatch(pairing.code, code)) {
      this.sendJson(res, 401, { error: "Invalid pairing code." });
      return;
    }

    // Single-use pairing code: consume immediately on match.
    this.activePairing = null;
    const token = randomBytes(32).toString("hex");
    this.sessions.set(token, now);
    evictOldest(this.sessions, COMPANION_MAX_SESSIONS);
    this.sendJson(
      res,
      200,
      { ok: true },
      { "Set-Cookie": `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/` },
    );
  }

  private serveStatic(pathname: string, res: ServerResponse): void {
    const entry = STATIC_ASSETS[pathname];
    if (!entry) {
      this.sendJson(res, 404, { error: "Not found" });
      return;
    }
    try {
      const content = readFileSync(join(this.options.assetsDir, entry.file));
      this.applySecurityHeaders(res, false);
      res.statusCode = 200;
      res.setHeader("Content-Type", entry.contentType);
      res.setHeader("Cache-Control", "no-cache");
      res.end(content);
    } catch {
      this.sendJson(res, 500, { error: "Companion UI asset missing" });
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    let pathname = "/";
    try {
      pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    } catch {
      this.sendJson(res, 400, { error: "Invalid URL" });
      return;
    }

    if (method === "GET" && STATIC_ASSETS[pathname]) {
      this.serveStatic(pathname, res);
      return;
    }

    if (method === "POST" && !this.isAllowedOrigin(req.headers.origin)) {
      this.sendJson(res, 403, { error: "Forbidden origin" });
      return;
    }

    if (method === "POST" && pathname === "/api/pair") {
      const parsed = await this.readJsonBody(req);
      if (!parsed.ok) {
        this.sendJson(res, parsed.status, { error: parsed.error });
        return;
      }
      this.handlePairAttempt(parsed.value, res);
      return;
    }

    const sessionToken = this.sessionFromRequest(req);
    if (!sessionToken) {
      this.sendJson(res, 401, { error: "Authentication required" });
      return;
    }

    if (method === "POST" && pathname === "/api/logout") {
      this.sessions.delete(sessionToken);
      this.sendJson(
        res,
        200,
        { ok: true },
        { "Set-Cookie": `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0` },
      );
      return;
    }

    if (method === "GET" && pathname === "/api/attention") {
      this.sendJson(res, 200, this.options.handlers.getAttention());
      return;
    }

    if (method === "GET" && pathname === "/api/events") {
      this.applySecurityHeaders(res, true);
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        Connection: "keep-alive",
      });
      this.sseClients.add(res);
      const cleanup = (): void => {
        this.sseClients.delete(res);
      };
      req.once("close", cleanup);
      res.once("close", cleanup);
      res.write(`event: attention\ndata: ${JSON.stringify(this.options.handlers.getAttention())}\n\n`);
      return;
    }

    const summaryMatch = /^\/api\/terminals\/([^/]+)\/summary$/.exec(pathname);
    if (method === "GET" && summaryMatch) {
      const terminalId = decodeURIComponent(summaryMatch[1]!);
      const summary = this.options.handlers.getTerminalSummary(terminalId);
      if (!summary) {
        this.sendJson(res, 404, { error: "Terminal not found" });
        return;
      }
      this.sendJson(res, 200, summary);
      return;
    }

    const resolveMatch = /^\/api\/interventions\/([^/]+)\/resolve$/.exec(pathname);
    if (method === "POST" && resolveMatch) {
      const parsed = await this.readJsonBody(req);
      if (!parsed.ok) {
        this.sendJson(res, parsed.status, { error: parsed.error });
        return;
      }
      const requestId = decodeURIComponent(resolveMatch[1]!);
      const { terminalId, generation, command } = parsed.value;
      if (typeof terminalId !== "string" || !Number.isSafeInteger(generation) || typeof command !== "string") {
        this.sendJson(res, 400, { error: "terminalId, generation, and command are required" });
        return;
      }
      const result = await this.options.handlers.resolveIntervention({
        requestId,
        terminalId,
        generation: generation as number,
        command,
      });
      if (!result.ok) {
        this.sendJson(res, result.status, { error: result.error });
        return;
      }
      this.sendJson(res, 200, { ok: true });
      return;
    }

    const promptMatch = /^\/api\/terminals\/([^/]+)\/prompt$/.exec(pathname);
    if (method === "POST" && promptMatch) {
      const parsed = await this.readJsonBody(req);
      if (!parsed.ok) {
        this.sendJson(res, parsed.status, { error: parsed.error });
        return;
      }
      const terminalId = decodeURIComponent(promptMatch[1]!);
      const { generation, text } = parsed.value;
      if (!Number.isSafeInteger(generation) || typeof text !== "string" || !text.trim() || text.length > COMPANION_MAX_PROMPT_CHARS) {
        this.sendJson(res, 400, { error: "generation and non-empty bounded text are required" });
        return;
      }
      const result = await this.options.handlers.sendPrompt({
        terminalId,
        generation: generation as number,
        text,
      });
      if (!result.ok) {
        this.sendJson(res, result.status, { error: result.error });
        return;
      }
      this.sendJson(res, 200, { ok: true });
      return;
    }

    const verifyMatch = /^\/api\/terminals\/([^/]+)\/verify$/.exec(pathname);
    if (method === "POST" && verifyMatch) {
      const parsed = await this.readJsonBody(req);
      if (!parsed.ok) {
        this.sendJson(res, parsed.status, { error: parsed.error });
        return;
      }
      const terminalId = decodeURIComponent(verifyMatch[1]!);
      const result = await this.options.handlers.runVerify({ terminalId });
      if (!result.ok) {
        this.sendJson(res, result.status, { error: result.error });
        return;
      }
      this.sendJson(res, 200, { ok: true });
      return;
    }

    this.sendJson(res, 404, { error: "Not found" });
  }
}
