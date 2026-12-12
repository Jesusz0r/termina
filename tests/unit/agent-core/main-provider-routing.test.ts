import { expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

it.each([
  ["github-copilot", "gpt-5.6-terra", "/responses", "input"],
  ["github-copilot", "claude-sonnet-5", "/chat/completions", "messages"],
  ["github-copilot", "claude-sonnet-5", "/v1/messages", "messages"],
  ["github-copilot", "claude-opus-4.7", "/v1/messages", "messages"],
  ["xai", "grok-4.20-0309-non-reasoning", "/v1/responses", "input"],
])("routes a real %s request for %s to %s", (provider, model, endpoint, inputField) => {
  const root = mkdtempSync(join(tmpdir(), "selt-copilot-routing-"));
  const auth = join(root, "auth.json");
  const capture = join(root, "request.json");
  writeFileSync(auth, JSON.stringify({ [provider]: { type: "api_key", key: "fixture-key" } }));
  const main = new URL("../../../agent-core/main.ts", import.meta.url).href;
  const script = `
    import { writeFileSync } from 'node:fs';
    globalThis.fetch = async (url, options) => {
      if (String(url) === 'http://127.0.0.1:12345/models') {
        return Response.json({ data: [{ id: ${JSON.stringify(model)}, supported_endpoints: [${JSON.stringify(endpoint)}] }] });
      }
      if (!options?.body) return Response.json({});
      writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ url: String(url), body: JSON.parse(options.body), headers: options.headers }));
      return new Response('fixture: stop after request capture', { status: 400 });
    };
    process.argv = [process.execPath, new URL(${JSON.stringify(main)}).pathname, '-p', 'Reply OK'];
    await import(${JSON.stringify(main)});
  `;
  try {
    const result = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], {
      cwd: root, encoding: "utf8", timeout: 15000,
      env: { ...process.env, HOME: root, SELT_AUTH_PATH: auth, SELT_CORE_TEST: "1",
        SELT_TEST_MODELS_URL: "http://127.0.0.1:12345/models", SELT_CORE_PROVIDER: provider,
        SELT_CORE_MODEL: model, SELT_TERMINAL_ID: "", SELT_EVENTS_DIR: "",
        SELT_CORE_SESSION_FILE: "", SELT_CORE_SESSION_ID: "", SELT_CORE_RESUME: "",
      },
    });
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    const request = JSON.parse(readFileSync(capture, "utf8"));
    expect(new URL(request.url).pathname).toBe(endpoint);
    expect(request.body[inputField]).toBeInstanceOf(Array);
    expect(request.body.model).toBe(model);
    if (model.endsWith("-non-reasoning")) expect(request.body).not.toHaveProperty("reasoning");
    if (endpoint === "/v1/messages") {
      expect(request.headers["anthropic-version"]).toBe("2023-06-01");
      expect(request.body.thinking).toEqual({ type: "adaptive", display: "summarized" });
    }
    if (endpoint === "/chat/completions") expect(request.body).not.toHaveProperty("thinking");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("falls back to provider-default and retries once when an API returns HTTP 400 rejecting reasoning.effort", () => {
  const root = mkdtempSync(join(tmpdir(), "selt-effort-fallback-"));
  const auth = join(root, "auth.json");
  const traceDir = join(root, "traces");
  const capture = join(root, "requests.json");
  mkdirSync(traceDir, { recursive: true });
  writeFileSync(auth, JSON.stringify({ openrouter: { type: "api_key", key: "fixture-key" } }));
  const main = new URL("../../../agent-core/main.ts", import.meta.url).href;
  const sseBody = [
    `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "ok" })}\n\n`,
    `data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", output: [], usage: { input_tokens: 12, output_tokens: 4 } } })}\n\n`,
  ].join("");
  const script = `
    import { writeFileSync } from 'node:fs';
    const captured = [];
    globalThis.fetch = async (url, options) => {
      const href = String(url);
      if (href === 'http://127.0.0.1:12345/models') {
        return Response.json({ data: [{ id: 'meta/nova-reasoner:free', supported_parameters: ['tools', 'reasoning'] }] });
      }
      if (href === 'https://models.dev/api.json') {
        return Response.json({});
      }
      if (!options?.body) return Response.json({});
      const parsed = JSON.parse(options.body);
      captured.push(parsed);
      writeFileSync(${JSON.stringify(capture)}, JSON.stringify(captured));
      if (captured.length === 1) {
        return new Response("Invalid value: 'medium'. reasoning.effort is not supported for this model", { status: 400 });
      }
      return new Response(${JSON.stringify(sseBody)}, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    };
    process.argv = [process.execPath, new URL(${JSON.stringify(main)}).pathname, '-p', 'Reply OK'];
    await import(${JSON.stringify(main)});
  `;
  try {
    const result = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], {
      cwd: root,
      encoding: "utf8",
      timeout: 15000,
      env: {
        ...process.env,
        HOME: root,
        SELT_AUTH_PATH: auth,
        SELT_CORE_TEST: "1",
        SELT_TEST_MODELS_URL: "http://127.0.0.1:12345/models",
        SELT_CORE_PROVIDER: "openrouter",
        SELT_CORE_MODEL: "meta/nova-reasoner:free",
        SELT_TRACE_DIR: traceDir,
        SELT_TERMINAL_ID: "",
        SELT_EVENTS_DIR: "",
        SELT_CORE_SESSION_FILE: "",
        SELT_CORE_SESSION_ID: "",
        SELT_CORE_RESUME: "",
      },
    });
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    const requests = JSON.parse(readFileSync(capture, "utf8")) as Array<Record<string, unknown>>;
    expect(requests).toHaveLength(2);
    expect(requests[0]!.reasoning).toEqual({ effort: "medium", summary: "auto" });
    expect(requests[1]).not.toHaveProperty("reasoning");

    const attempts = readdirSync(traceDir)
      .filter((name) => /^turn-\d+\.json$/.test(name))
      .sort((a, b) => Number(a.match(/\d+/)![0]) - Number(b.match(/\d+/)![0]))
      .map((name) => JSON.parse(readFileSync(join(traceDir, name), "utf8")))
      .filter((record) => record.recordType === "attempt");
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toMatchObject({ status: "fallback", effectiveEffort: "medium", fallbackReason: null });
    expect(attempts[1]).toMatchObject({
      status: "ok",
      effectiveEffort: "provider-default",
      fallbackReason: "unsupported-reasoning-effort",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
