/**
 * Consume launch-only session bindings before tools or extensions spawn children.
 * The process-local copy survives agent host reloads, but cannot be inherited
 * by a subprocess. Keep this function self-contained: the app embeds it in the
 * standalone hosts, which cannot import files from the app bundle.
 */
export function consumeAgentSessionEnvironment(): Readonly<Record<string, string | undefined>> {
  const key = Symbol.for("selt.agentSessionEnvironment");
  const state = process as typeof process & { [key: symbol]: Readonly<Record<string, string | undefined>> | undefined };
  const names = [
    "SELT_EVENTS_DIR",
    "SELT_TERMINAL_ID",
    "SELT_TRACE_DIR",
    "SELT_CORE_SESSION_ID",
    "SELT_CORE_SESSION_FILE",
    "SELT_CORE_RESUME",
    "SELT_CORE_READ_ONLY",
    "SELT_CORE_COMPANION",
    "SELT_HOST_PID",
  ];
  const captured: Record<string, string | undefined> = {};
  for (const name of names) {
    captured[name] = process.env[name];
    delete process.env[name];
  }
  if (!state[key] && names.some((name) => captured[name] !== undefined)) {
    state[key] = Object.freeze(captured);
  }
  return state[key] ?? captured;
}
