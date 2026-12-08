/**
 * CLI control surface: target parsing, project matching, the authenticated
 * Unix socket server, and the standalone client end-to-end over that socket.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CliControlServer, type CliControlHandlers } from "../../../electron/cli-server.ts";
import { runCliClient } from "../../../electron/cli-client.ts";
import { sendCliRequest } from "../../../electron/cli-client.ts";
import {
  MAX_CLI_MESSAGE_BYTES,
  matchLongestProjectRoot,
  parseOpenTarget,
  verifyStateToExitCode,
  type CliCommandRequest,
  type CliResponseEnvelope,
} from "../../../shared/cli-protocol.ts";
import { normalizePreviewUrl } from "../../../shared/web-preview.ts";

const roots: string[] = [];
const servers: CliControlServer[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "termina-cli-test-"));
  roots.push(root);
  return root;
}

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function startServer(
  handlers: Partial<CliControlHandlers> = {},
  userDataDir = tempRoot(),
): Promise<{ server: CliControlServer; userDataDir: string }> {
  const server = await CliControlServer.start(userDataDir, {
    open: async () => ({ ok: true, exitCode: 0, message: "opened" }),
    verify: async () => ({ ok: true, exitCode: 0 }),
    preview: async () => ({ ok: true, exitCode: 0, message: "previewed" }),
    attention: async () => ({ ok: true, exitCode: 0, data: { projects: [], items: [] } }),
    ...handlers,
  });
  servers.push(server);
  return { server, userDataDir };
}

/** Raw client for cases that bypass the typed request envelope. */
function rawRequest(socketPath: string, payload: string | Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    socket.on("connect", () => socket.write(payload));
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("end", finish);
    socket.on("close", finish);
    socket.on("error", (error: Error) => {
      // The server may reset the connection after its best-effort reply.
      if (chunks.length > 0) finish();
      else if (!settled) {
        settled = true;
        reject(error);
      }
    });
  });
}

function capture(): {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  out: () => string;
  err: () => string;
} {
  let out = "";
  let err = "";
  return {
    stdout: (text) => { out += text; },
    stderr: (text) => { err += text; },
    out: () => out,
    err: () => err,
  };
}

describe("parseOpenTarget", () => {
  it("prefers literal colon filenames, then :line:col and :line", () => {
    const root = tempRoot();
    const file = join(root, "app.ts");
    writeFileSync(file, "");
    const colonFile = join(root, "foo:12.ts");
    writeFileSync(colonFile, "");
    const nested = join(root, "a:1:2");
    writeFileSync(nested, "");
    const exists = (path: string): boolean => existsSync(path);

    expect(parseOpenTarget(file, root, exists)).toEqual({ path: file });
    expect(parseOpenTarget(`${file}:12`, root, exists)).toEqual({ path: file, line: 12 });
    expect(parseOpenTarget(`${file}:12:4`, root, exists)).toEqual({ path: file, line: 12, column: 4 });
    expect(parseOpenTarget("app.ts:3", root, exists)).toEqual({ path: file, line: 3 });
    // A filename that itself contains colons wins over position parsing.
    expect(parseOpenTarget(colonFile, root, exists)).toEqual({ path: colonFile });
    expect(parseOpenTarget(`${colonFile}:40`, root, exists)).toEqual({ path: colonFile, line: 40 });
    expect(parseOpenTarget(nested, root, exists)).toEqual({ path: nested });
    // Zero line/column numbers are not positions.
    expect(parseOpenTarget(`${file}:0`, root, exists)).toEqual({ path: `${file}:0` });
    expect(parseOpenTarget(`${file}:1:0`, root, exists)).toEqual({ path: `${file}:1:0` });
  });

  it("keeps a clean position for a file that does not exist yet", () => {
    const root = tempRoot();
    const missing = (): boolean => false;
    expect(parseOpenTarget("src/new.ts:9:2", root, missing)).toEqual({ path: join(root, "src/new.ts"), line: 9, column: 2 });
    expect(parseOpenTarget("src/new.ts:9", root, missing)).toEqual({ path: join(root, "src/new.ts"), line: 9 });
    expect(parseOpenTarget("src/new.ts", root, missing)).toEqual({ path: join(root, "src/new.ts") });
  });
});

describe("matchLongestProjectRoot", () => {
  it("matches exact roots and the longest nested prefix on a path boundary", () => {
    const repo = { canonicalRoot: "/repo" };
    const app = { canonicalRoot: "/repo/packages/app" };
    const foo = { canonicalRoot: "/foo" };
    const foobar = { canonicalRoot: "/foobar" };
    const projects = [repo, app, foo, foobar];

    expect(matchLongestProjectRoot(projects, "/repo")).toBe(repo);
    expect(matchLongestProjectRoot(projects, "/repo/other.ts")).toBe(repo);
    expect(matchLongestProjectRoot(projects, "/repo/packages/app/src/x.ts")).toBe(app);
    expect(matchLongestProjectRoot(projects, "/foo/x")).toBe(foo);
    expect(matchLongestProjectRoot(projects, "/foobar/x")).toBe(foobar);
    expect(matchLongestProjectRoot(projects, "/foobar")).toBe(foobar);
    expect(matchLongestProjectRoot(projects, "/unrelated")).toBeNull();
  });
});

describe("verifyStateToExitCode", () => {
  it("maps pass to 0, fail to 1 and every other state to 2", () => {
    expect(verifyStateToExitCode("pass")).toBe(0);
    expect(verifyStateToExitCode("fail")).toBe(1);
    for (const state of ["timeout", "cancelled", "stale", "idle", "running"] as const) {
      expect(verifyStateToExitCode(state)).toBe(2);
    }
  });
});

describe("main CLI wiring", () => {
  const main = readFileSync(new URL("../../../electron/main.ts", import.meta.url), "utf8");

  function span(startMarker: string, endMarker: string): string {
    const start = main.indexOf(startMarker);
    expect(start).toBeGreaterThanOrEqual(0);
    const end = main.indexOf(endMarker, start + startMarker.length);
    expect(end).toBeGreaterThan(start);
    return main.slice(start, end);
  }

  it("injects the CLI control env only for primary PTY spawns", () => {
    const spawn = span("beforeSpawn: (target) => {", "if (this.disposed || (owner && this.projects.get(owner.id) !== owner))");
    const guarded = spawn.slice(
      spawn.indexOf("if (!opts?.launch) {"),
      spawn.indexOf('if (type === "shell" && this.externalHooks) {'),
    );
    expect(guarded).toContain("env.TERMINA_TERMINAL_ID = target.id;");
    expect(guarded).toContain("env.TERMINA_TERMINAL_GENERATION = String(target.generation);");
    expect(guarded).toContain("env.TERMINA_CLI_SOCK = this.cliServer.socketPath;");
    expect(guarded).toContain("env.TERMINA_CLI_TOKEN = this.cliServer.token;");
    // Exactly one injection site for each capability value.
    expect(main.match(/TERMINA_CLI_SOCK/g)).toHaveLength(1);
    expect(main.match(/TERMINA_CLI_TOKEN/g)).toHaveLength(1);

    // Worldline candidates launch sandboxed copies, never the control env.
    const candidateLaunch = span("if (opts?.launch) {", "} else if (externalCli) {");
    expect(candidateLaunch).not.toContain("TERMINA_CLI_");
    // Project-controlled Verify and candidate commands get minted envs.
    expect(span("function verifyEnv(", "const AGENT_THINKING_LEVELS")).not.toContain("TERMINA_CLI_");
    expect(span("function candidateEnv(", "function verifyEnv(")).not.toContain("TERMINA_CLI_");
  });

  it("rejects non-localhost URLs for the preview subcommand", () => {
    expect(normalizePreviewUrl("https://example.com")).toEqual({
      ok: false,
      error: "Only localhost preview URLs are allowed",
    });
    expect(normalizePreviewUrl("http://localhost:5173").ok).toBe(true);
  });
});

describe("CliControlServer", () => {
  it("listens on a 0o600 socket and writes a 0o600 discovery file", async () => {
    const { server, userDataDir } = await startServer();
    expect(statSync(server.socketPath).mode & 0o777).toBe(0o600);
    expect(server.discoveryPath).toBe(join(userDataDir, "cli-control.json"));
    expect(statSync(server.discoveryPath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(server.discoveryPath, "utf8"))).toEqual({
      pid: process.pid,
      socketPath: server.socketPath,
      token: server.token,
    });
  });

  it("rejects a wrong or missing token", async () => {
    const { server } = await startServer();
    const wrong = await sendCliRequest({ socketPath: server.socketPath, token: "wrong" }, { type: "attention" });
    expect(wrong).toEqual({ ok: false, exitCode: 2, error: "Unauthorized" });

    const missing = JSON.parse(
      await rawRequest(server.socketPath, `${JSON.stringify({ command: { type: "attention" } })}\n`),
    );
    expect(missing).toEqual({ ok: false, exitCode: 2, error: "Unauthorized" });
  });

  it("rejects malformed commands", async () => {
    const { server } = await startServer();
    const response = await sendCliRequest(
      { socketPath: server.socketPath, token: server.token },
      { type: "verify" } as unknown as CliCommandRequest,
    );
    expect(response).toEqual({ ok: false, exitCode: 2, error: "Invalid request" });
  });

  it("caps requests at 64 KiB", async () => {
    const { server } = await startServer();
    const reply = await rawRequest(server.socketPath, Buffer.alloc(MAX_CLI_MESSAGE_BYTES + 1, "a"));
    expect(JSON.parse(reply.trim())).toEqual({ ok: false, exitCode: 2, error: "Request too large" });
  });

  it("lets a slow handler finish after the request line is read", async () => {
    const { server } = await startServer({
      open: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5_200));
        return { ok: true, exitCode: 0, message: "slow done" };
      },
    });
    const response = await sendCliRequest(
      { socketPath: server.socketPath, token: server.token },
      { type: "open", target: "a.ts", cwd: "/work" },
    );
    expect(response).toEqual({ ok: true, exitCode: 0, message: "slow done" });
  }, 15_000);

  it("uses a private fallback directory when the socket path is too long", async () => {
    const root = tempRoot();
    const longDir = join(root, "x".repeat(120));
    const { server } = await startServer({}, longDir);
    expect(server.socketPath.startsWith(longDir)).toBe(false);
    const socketDir = dirname(server.socketPath);
    expect(statSync(socketDir).mode & 0o777).toBe(0o700);
    await server.close();
    expect(existsSync(socketDir)).toBe(false);
  });

  it("removes its socket and discovery file on close, idempotently", async () => {
    const { server } = await startServer();
    expect(existsSync(server.socketPath)).toBe(true);
    expect(existsSync(server.discoveryPath)).toBe(true);
    await server.close();
    expect(existsSync(server.socketPath)).toBe(false);
    expect(existsSync(server.discoveryPath)).toBe(false);
    await server.close();
  });

  it("does not clobber a discovery file owned by another instance", async () => {
    const { server } = await startServer();
    const other = { pid: process.pid + 1, socketPath: "/tmp/other.sock", token: "other-token" };
    writeFileSync(server.discoveryPath, `${JSON.stringify(other)}\n`);
    await server.close();
    expect(JSON.parse(readFileSync(server.discoveryPath, "utf8"))).toEqual(other);
  });
});

describe("runCliClient over the control socket", () => {
  it("sends open with cwd, --no-focus and the terminal id", async () => {
    const requests: CliCommandRequest[] = [];
    const { server } = await startServer({
      open: async (req) => {
        requests.push(req);
        return { ok: true, exitCode: 0, message: `opened ${req.target}` };
      },
    });
    const io = capture();
    const code = await runCliClient(["open", "src/app.ts:12", "--no-focus"], {
      env: {
        TERMINA_CLI_SOCK: server.socketPath,
        TERMINA_CLI_TOKEN: server.token,
        TERMINA_TERMINAL_ID: "term-7",
      },
      cwd: "/work",
      stdout: io.stdout,
      stderr: io.stderr,
    });
    expect(code).toBe(0);
    expect(requests).toEqual([
      { type: "open", target: "src/app.ts:12", cwd: "/work", noFocus: true, terminalId: "term-7" },
    ]);
    expect(io.out()).toContain("opened src/app.ts:12");
  });

  it("returns verify --wait exit codes 0, 1 and 2", async () => {
    let next: CliResponseEnvelope = { ok: true, exitCode: 0, message: "pass" };
    const seen: CliCommandRequest[] = [];
    const { server } = await startServer({
      verify: async (req) => {
        seen.push(req);
        return next;
      },
    });
    const env = { TERMINA_CLI_SOCK: server.socketPath, TERMINA_CLI_TOKEN: server.token };
    const run = async () => {
      const io = capture();
      const code = await runCliClient(["verify", "--wait"], {
        env,
        cwd: "/work",
        stdout: io.stdout,
        stderr: io.stderr,
      });
      return { code, io };
    };

    expect((await run()).code).toBe(0);
    next = { ok: false, exitCode: 1, error: "tests failed" };
    const failed = await run();
    expect(failed.code).toBe(1);
    expect(failed.io.err()).toContain("tests failed");
    next = { ok: false, exitCode: 2, error: "timed out" };
    expect((await run()).code).toBe(2);
    expect(seen.every((req) => req.type === "verify" && req.wait === true && req.cwd === "/work")).toBe(true);
  });

  it("sends preview with the url", async () => {
    const urls: string[] = [];
    const { server } = await startServer({
      preview: async (req) => {
        urls.push(req.url);
        return { ok: true, exitCode: 0, message: `preview ${req.url}` };
      },
    });
    const io = capture();
    const code = await runCliClient(["preview", "http://localhost:5173"], {
      env: { TERMINA_CLI_SOCK: server.socketPath, TERMINA_CLI_TOKEN: server.token },
      cwd: "/work",
      stdout: io.stdout,
      stderr: io.stderr,
    });
    expect(code).toBe(0);
    expect(urls).toEqual(["http://localhost:5173"]);
    expect(io.out()).toContain("preview http://localhost:5173");
  });

  it("discovers cli-control.json and prints attention --json data", async () => {
    const data = {
      projects: [{ projectId: "p1", name: "demo", root: "/work", candidateRecoveries: [], terminals: [], working: 1, attentionCount: 2 }],
      items: [],
    };
    const { userDataDir } = await startServer({ attention: async () => ({ ok: true, exitCode: 0, data }) });
    const io = capture();
    const code = await runCliClient(["attention", "--json"], {
      env: { TERMINA_USER_DATA_DIR: userDataDir },
      cwd: "/work",
      stdout: io.stdout,
      stderr: io.stderr,
    });
    expect(code).toBe(0);
    expect(JSON.parse(io.out())).toEqual(data);
  });

  it("returns 2 with a clear message when Termina is not running", async () => {
    const noDiscovery = capture();
    expect(
      await runCliClient(["verify"], {
        env: { TERMINA_USER_DATA_DIR: tempRoot() },
        cwd: "/work",
        stdout: noDiscovery.stdout,
        stderr: noDiscovery.stderr,
      }),
    ).toBe(2);
    expect(noDiscovery.err()).toContain("Termina is not running");

    const deadSocket = capture();
    expect(
      await runCliClient(["verify"], {
        env: { TERMINA_CLI_SOCK: join(tempRoot(), "missing.sock"), TERMINA_CLI_TOKEN: "token" },
        cwd: "/work",
        stdout: deadSocket.stdout,
        stderr: deadSocket.stderr,
      }),
    ).toBe(2);
    expect(deadSocket.err()).toContain("Termina is not running");
  });

  it("prints help for --help and a usage error for unknown flags", async () => {
    const help = capture();
    expect(await runCliClient(["open", "--help"], { stdout: help.stdout, stderr: help.stderr })).toBe(0);
    expect(help.out()).toContain("termina open");
    expect(help.err()).toBe("");

    const bad = capture();
    expect(await runCliClient(["verify", "--bogus"], { stdout: bad.stdout, stderr: bad.stderr })).toBe(2);
    expect(bad.err()).toContain("Unknown option");
  });
});
