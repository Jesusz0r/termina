# Agent Core — Context Efficiency Principles

> **Status:** current architecture reference; implemented behavior is summarized below.

Design invariants for a self-owned agent kernel (`agent-core`). Stated as
principles, not implementations: each principle names the invariant, the rule
that follows from it, and how to verify it. Where a number appears it is an
example starting point, never the spec.

Status: implemented in `agent-core/main.ts` (+ `agent-core/main/`) and `agent-core/tui.ts` (frozen zones + append-only
storage + `/resume` replay, reclamation hysteresis + summarization with
handoff chaining + emergency overflow + truncate last resort, executable
stubs + structured inventories, waste attribution with models.dev pricing,
two-role routing map, bounded concurrency, cwd jail, grep/glob, unique first-occurrence
edit (replace_all), interruptible bash (optional `timeout_s`), `prune_context`, per-turn `[meter]` resource line, web_search, fetch, skill
index, prefix `cache_control` on tools and system (`{ type: "ephemeral" }` with no `ttl`; Anthropic default is 5 minutes), last history-block cache pin, GPT-5.6 explicit prompt cache, session `prompt_cache_key` by model family,
429 and network retry, model-aware `/effort`, live provider reasoning, request-only working-set overlay,
traces, provider auth, live model list, full-screen TUI, Termina sidecar host contract, core worldline session slice,
selectable bash approval policies, `/permissions`, `/skills`, /clear /compact, -p print, token/cache/context status, stdio MCP). Zone 1 is identity, environment,
user-global `~/.agents/AGENTS.md`, the skill index, then cwd `AGENTS.md`.
Skill bodies load with `read_file`. Skills come from `~/.agents/skills`
then `<cwd>/.agents/skills` (no ancestor walk). Truncated instructions
are overflow-recoverable. The kernel does not call the snapshot store.
`termina-core` stays the snapshot/Git owner. Credentials live in
`~/.termina/agent/auth.json` (`/login`, `/logout`). Providers: Anthropic
(API key only), OpenAI, ChatGPT Codex OAuth, GitHub Copilot, xAI, Google,
OpenRouter, OpenCode Go, OpenCode Zen.

The user-facing harness is those two `AGENTS.md` files plus skills. Skill
bodies stay out of zone 1. Future harness experiments land as a skill, a
project instruction, or a change to the single `FROZEN_IDENTITY` in
`agent-core/main/front-matter.ts`. Do not add a prompt optimizer, in-app
harness archive, second skill catalog, or a UI that edits sidecars, leases,
or the core protocol. Discovery and index caps stay in
`agent-core/main/skills.ts` and `agent-core/skill-index.ts`.

## Why this document exists

Wall-clock per agent turn is ~99% network wait. Money and tokens are spent on
exactly one thing: what sits in the context window. Provider prompt caches are
prefix caches — a byte change at position N re-bills everything after N.
Every efficiency property of an agent harness follows from respecting that one
fact.

## P1 — Context is an append-only log with explicit revisions

**Invariant**: between revision events, the request payload is byte-stable
except for its tail.

Rules:

- Order zones by volatility, freeze the front: system prompt, tool schemas,
  and the skill index never mutate mid-session. Skill bodies are not in
  zone 1; the model loads `SKILL.md` with `read_file`, so they sit in the
  transcript tail. If the tool set must change, start a new session rather
  than mutating zone 1–2. A `/plan` turn refuses non-read calls without
  changing that prefix; the next request in the same session still sees
  the frozen schemas (`agent-core/tool-eligibility.ts`).
- Dynamic front matter enters deterministically: environment, user-global
  `AGENTS.md`, the skill index, and project `AGENTS.md` are read once, at
  process start, in a fixed order. Two sessions with the same inputs must
  produce byte-identical frozen zones — any divergence makes the cache cold
  from byte zero.
- Corrections are new messages, never edits of old ones. A request may stamp
  `cache_control` on a copy of the last stable history block. That copy is not
  stored. Each admitted prompt captures a request-only working-set snapshot
  immediately before that prompt's durable message. Older snapshots remain
  at their original anchors, so a changed working set on a later prompt
  appends to the request instead of rewriting its earlier prefix. Tool turns
  and retries reuse the frozen snapshots. They are not stored in session logs
  or fork bundles, and resume starts without historical host snapshots.
  Revisions remove snapshots whose anchors leave visible history; all retained
  snapshots count toward context pressure.
  Do not send top-level automatic `cache_control`: that pins the suffix.
  Anthropic markers are `{ type: "ephemeral" }` with no `ttl`, so the
  cache uses the 5-minute default
  ([prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)).
- Revision events (compaction, prune) are the ONLY writes to the visible
  context, and they must be reconstructable: the storage log stays
  append-only (a revision is a new entry), or snapshots back the
  replaced bytes (Termina's store does). An implementation that mutates its
  only copy of history forfeits every guarantee below — forks, audits,
  recovery — so it is not an optimization, it is data loss.

Verify: replay adjacent requests within one logical prompt and revision and
diff the stable prefix. Across logical prompts, compare the overlay separately;
unchanged persisted history alone does not prove a reusable wire prefix.

Context water marks use `ceil(stringLength / 3)` as a conservative estimate.
This is not a tokenizer. The prune planner uses `ceil(chars / 4)` only to
estimate reclaimed space. Provider usage is authoritative after a request.
The fallback context window is 1,000,000 tokens for Anthropic, 1,048,576
for Google, 500,000 for xAI, and 128,000 for unknown providers
(`UNKNOWN_CONTEXT_FLOOR`). Anthropic Haiku uses 200,000. A live model
catalog can provide another value. There is no
1,000,000-token run cap. Context reclamation is driven by the window's
high-water mark, not a fixed token total. A logical run — parent or spawned
subagent — has no turn-count, tool-call, or wall-clock fuse, and does not
re-open a finished answer for verification or review. Stall detection stops
unproductive loops. Five consecutive server-tool `pause_turn` continuations
still stop a wedged provider stream; a client tool turn resets that streak.
A natural final answer ends the run.

### Measuring prefix composition

Run `node --experimental-strip-types --no-warnings scripts/prefix-measure.ts .`.
This read-only report counts UTF-8 bytes at the canonical front-matter assembly
boundary; it does not print instruction text or contact a provider. It includes
user/project instructions and skill indexes when present. Environment toolchain
probes are disabled for this report, so its system total is not an exact live
request size.

The same command serializes a labeled synthetic 32-tool MCP catalog and a
16-message history through the existing Responses mapper. It compares eager
schema bytes against deferred discovery, then tests unchanged versus changed
working-set overlays. Whole matching input items are counted, not provider
cache hits, billable tokens, or partial-item matches.

Observed on 2026-09-23 in this working tree:

- System: 21,732 bytes — identity 2,841; environment 456; skill index 4,451;
  project instructions 13,978; separators 6. No user instructions were included.
- Synthetic MCP contribution: 35,981 serialized tool bytes eager versus 995
  deferred; first schema search result 1,132 bytes. Built-ins are excluded.
- With the former single prepended overlay, the synthetic next prompt with
  the same overlay retained 17 complete matching input items (34,051 serialized
  item bytes). A changed overlay retained zero complete matching input items,
  while instructions and tools remained identical.

Observed on 2026-10-05 after anchoring request-only snapshots: both unchanged
and changed working sets retain all 17 prior input items (34,051 serialized
item bytes) in that same synthetic fixture. The new snapshot sits before the
new prompt, not at a moving tail on every tool turn.

These are structural measurements, not an end-to-end savings claim. Discovery
adds model turns and history content. Exact content-prefix equality permits
reuse but cannot prove a provider cache hit, routing decision, or retention.
Diagnostics compare the full post-protocol sequence, including snapshots,
while ignoring only provider cache-marker metadata. Google coalescing can
change the final serialized item despite a shared token prefix, so whole-item
evidence remains conservative.

### Cache indicator semantics

The settings indicator shows `cache last`, `recent10`, and `session` shares
for main-model requests. Each share is cache-read tokens divided by total
input tokens; `recent10` is token-weighted across up to ten completed main
requests, not a percentage of requests that hit. Session totals are local to
this process, not restored lifetime billing. Model changes reset the recent
window; `/clear` resets all usage totals. Summary requests contribute to overall
token counts and appear separately as `summary … in/… out`, without diluting
main-model cache shares.

Unknown input or cache-read counters make the corresponding share `--`.
Missing cache writes count as zero only on a known writeless route; otherwise
they remain unknown. Direct OpenAI GPT-5.6+ supports write accounting, so
unreported writes remain unknown there, as on Codex and unverified relay
schemas. Normalization uses the provider and model of each request. Unknown
requests stay in the recent window until eviction rather than disappearing
from the sample.

Provider references: [OpenAI prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching),
[xAI usage and pricing](https://docs.x.ai/developers/advanced-api-usage/prompt-caching/usage-and-pricing),
and [Anthropic prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching).
Existing `scripts/trace-baseline.ts` and the opt-in live cache probe provide the
next measurement layer. Provider-measured savings remain unknown here.

## P2 — Separate reclamation from summarization

**Invariant**: clearing bulk and compressing meaning have different costs,
different invalidation sizes, and different failure modes. One mechanism for
both couples them badly.

- **Reclamation** (cheap): drop or stub bulky payloads — old tool outputs,
  file bodies. Structure stays: the call, its arguments, its outcome status.
  The model keeps the plot and loses the footage.
- **Summarization** (expensive): collapse whole spans into a synthesized
  handoff. Run rarely; every run re-ingests the summarized span at full input
  price plus output price, then re-bills the tail once.

Rule: reclaim first, summarize only when reclamation cannot keep the window
under budget. Most sessions should never summarize.

Session Search walks the append-only JSONL (including prune `reproduce:`
receipts and tool-error text) so a summary is never the only remaining
record of a tool turn. Sidecars stay off the user-facing search surface.

Verify: count summarizations per run — target near zero on short tasks;
reclamations may be frequent but must touch only content outside the
protected window (P3).

## P3 — Evict backwards, protect recency

**Invariant**: the probability the next turn references content decays with
age. All eviction walks newest→oldest behind a protected window.

Rules:

- Never evict inside the protected window, regardless of pressure.
- Hysteresis lives on the fill level, not on batch size: revise only when
  context crosses a high-water mark (e.g. 80% of usable window); when
  revising, reclaim enough to fall clearly below a low-water mark (e.g.
  60%). A context hovering between the marks revises nothing. Without the
  low-water rule a session near the threshold revises every turn and pays
  full price every turn.
- All durable revisions invalidate the last request's billed-pressure sample,
  including pruning. Do not trigger a second revision against the old view.
  Automatic summaries batch newly evictable history across the high/low-water
  gap (20% of usable input); the previous handoff does not count as new history.
  Explicit `/compact`, hard-window fitting and provider-overflow recovery may
  fold a smaller span without changing protected-turn boundaries. Never
  summarize only the previous handoff, or install a summary that does not
  reduce the local token estimate. Originals remain in the session log.
- Budgets are fractions of the model's window, clamped to sane absolutes —
  fixed token constants break across 8k and 1M-window models.
- Revisions happen at turn boundaries (between user→assistant pairs), never
  mid-turn — with one sanctioned exception: a provider context-overflow
  rejection mid-turn authorizes an emergency revision of the failing turn,
  stubbing the offending payload in place. Forbidding revisions there
  deadlocks the session: it can neither resend nor revise.
- Turn-boundary revisions keep every historical state coherent, which
  matters twice: for provider caches, and because Termina forks sessions
  from moments. A fork replays that moment's own frozen zones, not the
  current ones.

Verify: no revision event ever alters a part inside the protected window;
forking from any pre-revision moment still materializes a coherent session.

## P4 — Lossy where bulky, lossless where structural

**Invariant**: what the model needs long-term is decisions, file inventory,
and outcomes — not raw bytes. Raw bytes are recoverable from disk anyway.

Rules:

- Stubbed content says what was lost and how to get it back, and the "how"
  must be executable by the model: a stub carries the command that
  reproduces the output (`[cleared: test run, 18k tokens — re-run 'npm
  test' to reproduce]`). A pointer alone is not recovery: Termina's
  timeline garbage-collects old moments too, so a seq reference may dangle;
  the reproducing command is the durable half, the pointer the convenience.
- Carry structured state across revisions as data, not prose: file-read /
  file-modified inventories extracted deterministically from tool calls,
  attached to each handoff. Do not trust a summarizer model to preserve
  inventories it was not asked to keep.
- Tool outputs carry caps with escape hatches: truncation markers name the cap
  and the command to fetch more. Nothing is silently dropped.

Stubs recover through the reproducing command and the append-only session
JSONL, which keeps originals. The kernel does not call the snapshot store
and does not put a timeline sequence in the stub.

Captured mutation moments use the paired tool-result message's persisted
storage sequence. `agent-core/main.ts` emits ordinary `tool_end` records only
after that message is stored, carrying its exact `entryId`; a tool start is
not a session-fork address. Main joins that address to the existing captured
source state before publishing the moment. Forking through an unanswered
assistant tool call would break structural pairing and is not allowed.
Timeline IPC deliberately omits file content, so absent content in a push
is not proof of an absent snapshot. Retention limits and unavailable content
must be disclosed without substituting current source as historical evidence.

## P5 — Measure waste as money, attribute it to causes

**Invariant**: cache hit rate alone is vanity. The number that matters is
dollars billed above the cache-read rate, and *why* they were billed.

Rules:

- Per-turn miss uses `min(previous total, current total) − cached read`.
  This is a cheap upper-bound heuristic, not an exact prefix comparison.
  Misses at or below the 1,024-token noise floor are ignored.
- Attribute each measured miss as `post-revision`, `idle-expired`, or
  `unexplained`. Model changes reset the previous-prompt baseline instead of
  creating a separate cause. Attribution runs per terminal stream.
- Prefix-flip evidence compares current durable provider input at the previous
  successful request's item boundary. Whole-history growth is not a flip.
  Cache markers are excluded from content fingerprints; diagnostic limits or
  ambiguous coalesced boundaries produce unknown evidence. Working-set changes compare requests,
  not a flag latched for the entire run. Traces retain hashes and item counts,
  never a second copy of prompt content.
- Codex probe evidence (2026-09-10, synthetic inputs only): moving-tail and
  append-only histories both reported zero cache reads at about 6.5k tokens.
  A 22.7k-token control also reported zero reads for a byte-identical replay
  and both layouts. The route rejected `prompt_cache_breakpoint` as unsupported.
  A separate two-request diagnostic probe used a 2,915-input-token synthetic
  baseline (zero reported cache reads/writes), then replayed the same request
  with only `comparison_response_id` added. Codex returned HTTP 400:
  `Unsupported parameter: prompt_cache_options`; no comparison was available.
  Those synthetic probes did not isolate overlay position. Live-session
  evidence (2026-09-11, per-item wire hashes) later established that a
  *trailing* working-set overlay breaks prefix extension: history grows
  before it, so every tool turn diverges at the first history item and
  cache reads pin at system+tools size. The overlay is therefore
  prepended, keeping persisted history append-only on the wire.
  Sources: [prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching)
  and [diagnostics](https://developers.openai.com/api/docs/guides/prompt-caching/diagnostics).
- Traces are JSON files, not sidecar events. They record usage, estimated
  cost when the local price catalog has a match, measured waste tokens and
  cause, revision count and kinds, and overflow attempts.
- `pnpm run report:agent-core <trace-directory>` validates retained links
  against the bounded `trace-index.json` identity ledger. A known evicted
  attempt can validate a retry, parent, or settlement link without inventing
  its usage, cost, or outcome. Reports count those references and stay
  incomplete. Unknown identities, cross-task/run links, and malformed
  retained parents are still rejected; retention alone is not proof. It also
  prints tool-turn batching stats derived from main-attempt `toolNames`.

Verify: every measured miss has one recorded cause or is below the noise floor.

## P6 — Routing changes cost, never behavior

**Invariant**: model choice per role is configuration; correctness may not
depend on it.

Rules:

- Fixed role→model map: frontier for the main loop; cheap models for
  mechanical work (summarization, classification, search hits).
- No silent escalation or downgrade logic in v1. A cheap-model failure
  surfaces as an error; humans adjust the map.
- Sub-sessions apply the same principles locally: their own frozen zones,
  their own stable prefixes. Do not promise cache sharing between parent and
  child — worker briefings differ byte-for-byte, so no shared prefix exists.

## P7 — Latency comes from scheduling, not language

Streaming always on (first-token latency is the metric). Independent tool
calls run concurrently behind a small bound; dependent calls stay sequential.
No speculative prefetch — reads are on demand. The loop language contributes
milliseconds to a seconds-scale path; Rust buys packaging, startup, and
footprint, not these numbers.

### Tool-call safety and progress

- Window close detaches the renderer; explicit app quit disposes the sessions.
  `electron/terminal-runtime.ts` retains the PTY, sidecar cursor, and viewer
  registry across a new window. It fences new mutation admission as soon as
  close is requested and drains admitted actions before the window disappears.
  Core tools outside `READ_TOOLS`, including child tools and direct `!` commands,
  are admitted by main through `mutation_request` / `mutation_finished`, under
  the terminal's source admission. They do not hold the exclusive workspace
  write lease, so editor saves and sibling writers are not blocked by a long
  command. A detached request must use the existing TUI approval picker, then
  request a fresh admission after reattachment. Background subscribers do not
  grant write authority. Native owner exit and child stream teardown release
  their admissions. The closing window hides at once; reopening during the
  drain shows the same window and admits actions again. Agent processes watch
  their explicit host PID and, where available, birth identity, then use the
  existing shutdown path to stop tools and close the session writer when the
  host dies. Retained-session lock recovery stays with its existing owner.
  Resume appends an error result for a trailing unanswered local tool call:
  its outcome is unknown, and the call is never replayed. Existing session
  bytes and completed results stay intact. This also applies to child resume.
- `agent-core/tool-dispatch.ts` owns tool-argument decoding. After a failed JSON
  parse, it makes one syntax-only attempt: remove trailing commas outside strings
  and parse once more. It never changes commands, paths, field names, or values.
  Already parsed inputs (including schema-invalid objects) are not rewritten;
  schema errors follow the normal tool-error path. Non-objects and unrepairable
  JSON keep the normal provider error. Complete client calls share this owner
  across providers; truncated streams and server-executed tool records stay
  strict. Stream salvage does not repair arguments or request another model turn.
  Provider input contracts: [OpenAI function calling](https://developers.openai.com/api/docs/guides/function-calling),
  [Anthropic tool streaming](https://platform.claude.com/docs/en/agents-and-tools/tool-use/fine-grained-tool-streaming),
  [Gemini function calling](https://ai.google.dev/gemini-api/docs/function-calling).
- `agent-core/tool-dispatch.ts` validates built-in arguments against their
  published schemas before sidecar formatting, approval, or execution. Missing
  write/edit bodies are errors, never implicit empty writes. Domain-specific
  validation stays with each tool's owner; MCP schemas stay server-owned.
- `read_file` reads one path (with optional line range or byte continuation).
  `read_files` reads 1–10 whole files or lists directories through the same
  bounded reader; it does not accept offsets or line ranges. Tool schemas also drive runtime argument
  validation; unsupported fields are rejected rather than silently ignored.
- Glob traversal starts at the literal path prefix, preserving ancestor ignore
  rules and confinement without spending its visit budget on unrelated trees.
  Packaged releases include checksum-pinned ripgrep; the resolver prefers that
  executable over trusted PATH locations. The bounded JavaScript fallback remains
  available when no trusted ripgrep can be resolved.
- First-turn session admission waits asynchronously on the shared retention
  lock. Cancellation and permanent lock corruption fail closed; waiting never
  bypasses capacity checks or deletes unreadable locks. The wait reason is
  explicit lock state, not inferred from diagnostic wording.
- Only consecutive `read_file`, `read_files`, `grep`, `glob`, and `fetch` calls run concurrently
  (at most four). Writes, bash (default 600 s, model-configurable `timeout_s` 1–1800),
  `prune_context`, subagents, and unknown/MCP tools are ordering barriers. Identical reads
  share an execution only inside an uninterrupted read segment of one response. Adjacent
  duplicate actions are explicitly refused, not silently run twice. No result cache crosses
  a mutation or turn.
- `prune_context` lets the model reclaim older tool outputs and thinking blocks via a
  durable `prune` revision after finishing a subtask without waiting for `HIGH_WATER`.
  It is admitted on interactive and `/plan` turns, and excluded from read-only research children.
- `agent-core/stall.ts` tracks exact repeats, normalized failures, and cycles up
  to eight turns using a bounded 24-turn hash window. Three repetitions produce
  model-visible recovery guidance (failed edits: re-read and copy a snippet;
  empty searches: broaden scope; identical successful reads: write_file/edit
  instead of reading again; a rejected call shape: use the declared arguments);
  three more repetitions of that same loop stop the run. A schema or call-shape
  rejection is the same failure even when the rest of the input changes.
  Changed observations break exact-repeat and cycle matches; re-reading
  unchanged text and oscillating edits do not count as progress. Successful
  calls mixed with repeated failures do not reset the normalized-failure
  tracker. That mixed-result policy is unchanged.
- Every admitted client call gets one paired result, including calls refused
  for duplication or cancellation. Duplicate call IDs fail
  admission. Recovery notes and a one-line `[meter]` resource summary (skipped on
  `/resume` transcript display) are appended after results, or nested inside a
  result when a server tool is unresolved, preserving the provider's continuation rules.
- A spawned subagent is never automatically restarted after failure, crash, or
  cancellation: it may already have changed files. Only failures before a
  child launches may retry (three attempts total). Explicit resume retains the
  prior session. Cancellation escalates from SIGTERM to SIGKILL after five
  seconds; claims remain held until the child has closed.
- The host creates a child's session through the session worker before it
  admits the run, so retained-session scanning stays off Electron's main thread.
  Lock-wait expiration rejects the spawn instead of killing a child the parent
  already counted on. Cancellation aborts pending admission, and launch
  rechecks the run and parent after lock waits.

### Canonical human intervention

`agent-core/main/approval.ts` owns the lifetime of the existing human permission
pickers: bash, protected-file edits, and child requests displayed in the parent's
TUI. Permission policy and serialization remain in `agent-core/main.ts`.

- Only a successfully displayed picker emits `intervention_requested`, with a
  bounded `requestId`, `kind: "permission"`, and producer epoch milliseconds
  `since`. Queued prompts and headless parent-approval channels are not human
  intervention events. Prompt text and command content stay in the TUI: the
  event carries a sanitized `promptSummary`, offered `choices`, and
  `resolvableRemotely: true` only when the caller explicitly wired a remote
  watcher (Electron mints `TERMINA_CORE_COMPANION=1` at spawn only when the
  companion preference is on); otherwise it stays minimal and fails closed
  for remote resolution.
- Answer, cancellation, teardown, and a child's original approval deadline pair
  the request with `intervention_resolved` using the same identity. Cancellation
  also invalidates queued human prompts and cleans up their child requests.
- `electron/sidecar/parse.ts` validates the payload;
  `electron/agent-activity.ts` owns reduction into
  `AgentActivityView.intervention` (`AgentIntervention | null` in
  `shared/types.ts`). Duplicate requests preserve the original `since`; unrelated
  activity and parent settlement do not consume a pending child picker. Only
  the matching resolution or terminal exit clears it.
- Main publishes this view through the existing roster, timeline, project work
  summary, and work overview. Real permission waits are blocked with reason
  `permission-required`; other blocked reasons never imply human input.
  `workOverview` puts real interventions first, oldest first with stable ties,
  and its attention identity includes the pending request so a replaced picker
  invalidates an old target. Renderer refreshes track that identity and age;
  background notifications do not initiate terminal navigation.

Failed checks, internal waits, result review, and questions expressed only as
model text are not permission interventions. This contract does not change
project-entry navigation or automatically answer, approve, execute, or promote
anything.

### Delegation and waiting policy

These defaults are policy choices, separate from the admission and cancellation
safety guarantees above:

- One subagent is a normal delegation. More children are useful only for
  independent work; there is no minimum fan-out or rollback when only one
  sibling is admitted. The four-run cap and one-level depth limit still apply.
- `spawn_subagent` accepts `read_only: true` for research. The child can use
  `read_file`, `read_files`, `grep`, and `glob`. It refuses edits, bash,
  browsing, MCP, and child spawning, including with full parent approval.
  Resuming that run preserves the restriction. Ordinary Dispatch workers keep
  their existing write claims. Results use the existing bounded delivery; no extra
  summarizer replaces the child's result.
- Child assistant comments can reach the parent while the child works. Tool-name
  summaries and intermediate tool traces are not injected into the parent.
  The final result is delivered when the run settles.
- Retention-lock waiters allow up to 12 seconds for a live owner and 5 seconds
  for an unreadable lock. The parent's subagent-admission budget is 30 seconds
  (the live-owner budget plus 18 seconds). These are latency budgets, not
  evidence that admission will succeed or permission to bypass a lock. Expired
  waits fail closed; cancellation remains available during the wait.

### Working notes through a skill

The optional [notes skill](../examples/skills/notes/SKILL.md) saves observations
and open questions for later recall. Copy the whole `notes` folder, including
`scripts/` and `package.json`, into `~/.agents/skills/notes` or
`<project>/.agents/skills/notes`.
Use `/skills notes save ...` or `/skills notes recall <path>`. The existing
discovery index exposes the skill; its body and the notes stay out of zone 1.
Nothing loads note contents at startup, and notes have no path-rule marker.

The skill's `scripts/save-note.ts` runs with
`node --experimental-strip-types` through the normal bash tool in the project
directory. Node.js 22.6 or later is required; the skill's own `package.json`
declares its module format, with no dependencies or compilation step. It takes
note text on stdin, accepts no destination argument, and
exclusively creates `.termina-notes/<generated-id>.md`. It never updates an
existing note or writes an instruction file. Corrections create another note.
It rejects a symlinked notes directory and caps each note at 16 KiB. The skill
forbids secrets and reads saved notes with the existing `read_file` tool on
demand. Installing the template adds no memory service or startup hook.

Normal bash approval and the host write lease still apply, including when
another terminal is writing. Project notes are ordinary source files captured
by `core/`, subject to the project's ignore rules, and can follow normal
promotion. Saving or reading a note does not run Verify or complete a Plan Board
task. Notes about earlier checks are unverified context for the current task.
The helper constrains the notes operation; it does not remove the agent's
ordinary tools for unrelated implementation work.

The instructions and saved notes remain Markdown. TypeScript provides the
executable destination checks. See [Node's native TypeScript support](https://nodejs.org/api/typescript.html).

### File-scoped review workers

Add `@review` to a Plan Board task with explicit file paths, for example
`Review src/auth.ts src/session.ts @review`, then use the existing Dispatch
action. The task uses the same file claims, worker limit, briefing, and terminal
as other Dispatch tasks. Overlapping implementation workers wait until the
review releases its claims. Each review path must resolve to an existing file
inside the project, including through symlinks. Directory and pathless reviews
are rejected. Use Change Review for a whole diff, or name its files explicitly.

The review worker declares only `read_file`, `read_files`, `grep`, and `glob`.
It refuses shell commands, writes, network tools, MCP connections, and child
workers even with `always` permissions or fabricated tool calls. This launch
policy survives model changes, `/clear`, `/new`, and follow-up prompts. Main
also refuses mutation requests from that terminal. Related files remain
readable for context; the claims identify the review assignment, not a read
sandbox. A task assigned to a Worldline cannot also request this review mode.

The reviewer reports concrete findings with file, line, failing scenario, and
evidence in its terminal. It must disclose unavailable comparison context or
checks. No report is promoted or applied automatically. A settled review with
no edits retains the normal `incomplete` Dispatch result and leaves its task
pending; a report is not implementation or passing Verify evidence. The owner
decides which findings to fix. There is no review IPC or separate claims store.

An optional [review skill template](../examples/skills/review/SKILL.md) prepares
these tasks using the existing skill discovery. Copy its folder to
`~/.agents/skills/review` or `<project>/.agents/skills/review` to use it; the app
does not install another skill catalog.

Regression coverage: `stall-tracker.test.ts`, `tool-dispatch.test.ts`,
`main-tool-loop.test.ts`, `main-steering.test.ts`, `plan-slash.test.ts`,
`session-admission-wait.test.ts`, `provider-tool-args.test.ts`,
`tests/unit/electron/session-admission-worker.test.ts`, and
`tests/unit/electron/subagents-host.test.ts`. Main-loop tests use real local
execution with mocked provider streams and isolated projects/HOME/session roots.
These are execution guarantees, not a claim that a model will never propose
redundant work or that arbitrary remote operations are exactly-once.

Provider references reviewed for result pairing and execution order:
[Claude tool-call lifecycle](https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls),
[parallel tool use](https://platform.claude.com/docs/en/agents-and-tools/tool-use/parallel-tool-use),
and [OpenAI function calling](https://developers.openai.com/api/docs/guides/function-calling).

## Targets

| Metric | Target | Notes |
|---|---|---|
| Cached share of input tokens per task | > 95% | provider-dependent; routing key is the session id |
| Summarizations | ≤ 1 per 50 turns | scales with session length; short tasks expect zero |
| Unexplained cache-waste tokens | 0 | investigate every occurrence |
| p50 first-token latency | < 1 s | provider-dependent floor |

## Auth

The kernel owns a full-screen TUI in a tty: a two-row model and usage
header, scrolling transcript, input, slash menu, and footer. The model row
shows the effective reasoning effort. New engines start at `medium` and clamp
that choice to the current model and protocol: Messages Claude uses native
thinking, Responses uses `reasoning.effort`, and GLM 5.2 Completions uses
`reasoning_effort`. `/effort` lists only supported levels:
`off`, `minimal`, `low`, `medium`, `high`, `xhigh`,
and `max`. The extra-high level is `xhigh`; there is no `ultra` level. The
usage row shows cumulative input/output tokens, cumulative
cache-read share, estimated current context-window use, and the last priced
main-model call. Typing `/` lists commands;
Tab completes; arrows move the highlight. `/help` prints the same list.
`/doctor` renders the frozen loaders' skill-index omission count, scan cap,
and user/project instruction load/truncation state, plus the MCP client's
latest connection failures. Failures expose only server names and bounded
error codes, never connection notes, credentials, or environment values.
The command does not rebuild the prefix, connect a server, or start a turn.
Path-scoped rules use the same skill index. Add a `paths` field to a
`SKILL.md` front matter, for example `paths: ["src/**/*.ts", "tests/**"]`.
Use a single-line JSON array of up to 16 project-relative glob strings,
each at most 256 characters. The existing glob matcher supports `*`, `**`,
and `?`; parent segments, absolute paths, braces, and character classes are
not supported. Skills disabled for model invocation remain excluded.

`read_file`, `read_files`, `edit`, and `write_file` attach matching rule
bodies to their own results. All attached rules share an 8 KiB UTF-8 limit;
truncated results point back to the indexed `SKILL.md` files. File content,
errors, and read continuation metadata remain intact. Matches use canonical
files inside the current project. Parent-directory skills are not discovered,
and symlinks leaving the project do not activate a rule. Rule bodies are read
on demand, never placed in the system prefix or a second catalog.

`/skills` lists discovered skills from the frozen index; selecting one
(or `/skills <name>`) starts a turn that reads that `SKILL.md` with `read_file`.
`/login` opens a provider picker. OAuth is the provider name (`OpenAI`);
API key is `OpenAI (key)`. OpenAI OAuth is the ChatGPT Codex subscription;
OpenAI key is the platform API. Anthropic is paste-key only
(`/login anthropic` or `/login anthropic key`). Claude subscription OAuth
is not a login method; a stored subscription token is ignored. `/login
[provider] [oauth|key]` and `/logout [provider]` still run when typed in
full. Supported ids: `anthropic`, `openai-codex`, `github-copilot`, `xai`,
`openrouter`, `openai`, `google`, `opencode-go`, `opencode-zen`. OpenCode
Go and Zen are paste-key logins (`/login key opencode-go`, `/login key
opencode-zen`).

Agent-core stores credentials in `~/.termina/agent/auth.json` (mode 0600).
A stored credential wins over that provider's env key. OAuth tokens refresh
once on expiry or 401. After login the kernel loads that provider's live
model list. Startup loads the active provider first and fills in the rest
behind it, so the first `/models` already lists every authenticated
provider. `/models refresh` (or `reload`) forces a refetch; typing
`/models` in the TUI lists them. `/model <id>` or `/model <provider>/<id>`
selects one. `/permissions` opens a picker for `Always approve`, `Ask on dangerous requests`,
or `Always ask`. Bash approval prompts also use arrow-key selection instead of typed letters.
The dangerous mode recognizes destructive command patterns; it is not a shell sandbox.
The file uses the core credential shape (`api_key` with a key, or `oauth`
with access and refresh tokens), independent of any other agent's format.

The host owns session resume. `TERMINA_CORE_SESSION_FILE` is the stable
`<session-id>/current/session.jsonl` address under the app user-data
`agent-sessions/<project>/` directory. The current session is a bundle:
numbered immutable JSONL parts, the active `session.jsonl`, and referenced
images all live in `current/`. `TERMINA_CORE_RESUME=1` replays the ordered
segments at process start. A failed replay moves `current/` to a unique
`bad-<stamp>/` directory. A new prompt moves a non-empty `current/` to an
`archive-<stamp>/` directory before it creates a fresh current session.
`/clear` uses the same archive rotation. Session Search reads current and
archived bundles as logical sessions. Closing a tab keeps every non-empty
session bundle.

Messages submitted while the agent works steer the current run at the next
safe boundary. A model response or an already-started group of tools finishes
first; tools from that response that have not started are skipped. Their
results record that they did not execute, then the steering messages enter
conversation history in submission order before the next model call. Steering
also wakes a parent waiting for background agents. It does not interrupt a
running tool or answer an approval prompt. Unfinished provider-side tools must
complete before new user text can enter their conversation.

The input queue holds up to 16 messages; a full queue rejects the new message
explicitly and restores it to the composer. Failed image/session persistence
retains undelivered queued messages; after fixing the error, press Enter to
retry them in order. Admission reserves the queued head's slot and never
replaces a newer composer draft. Unfinished provider tools also hold back
steering and child messages. If their continuation budget is exhausted, the
queue is retained; `/clear` archives the interrupted conversation before Enter
can retry those messages safely. `/plan` and `/skills` submissions keep their
command behavior and wait until the current task finishes; later
queued text does not jump ahead of them. Other slash commands retain their
usual immediate or busy-state behavior. Input received during final
checkpointing starts the next run rather than changing the settled run.

An actual `/plan` rewrite refuses effectful client tools in the existing
`agent-core/main.ts` execution gate. It admits only the established read tools
and local `search_mcp_tools` discovery; bash, MCP execution, and subagent
spawn/redirection are refused before executor entry.
Plan publication and this refusal are separate submit facts: a parsed task
list only clears publication debt, never tool refusal. A later non-plan user
request, including durable in-run steering, clears the refusal even if its
reply is still being published to the board. `/clear` and `/new` reset both.
The gate does not prevent user-initiated editor changes or Dispatch actions.

Clipboard and Finder image drops never enter the pty. The host writes
validated PNG, JPEG, WebP, and GIF files next to the sidecar as
`image-<terminal>-<id>.<ext>` and a pending list `images-<terminal>.json`.
A core terminal accepts at most four pending images, each at most 4 MiB.
The batch attaches to the next delivered user message, including in-run
steering. Attachments belong to the terminal's pending batch, not to individual
queued lines. When delivering that message, the kernel claims the list, copies
persisted files into the bundle's `current/` directory (`<session-id>-img-N.png`),
appends the user message, and only then acknowledges the claim. Failed
acknowledgment is retried before the next delivery, without attaching the same
images to another queued message. Pending attachments require session storage.
A crash before persistence leaves the claim in place so the next prompt recovers
the bytes. The prompt payload keeps refs, not bytes.
Non-image drops on a core terminal insert `@relative/path` into the
composer (in-project, tag-safe paths) or a POSIX-quoted absolute path,
and do not submit them. Mixed drops attach the images and paste the
paths. Image attach is best-effort: a full queue, a corrupt file, or extra
images past the cap still paste as paths instead of failing the batch.
Shell terminals do not attach image bytes; a drop inserts
POSIX-quoted absolute paths through xterm paste and does not submit them.

The TUI transcript keeps assistant, thinking, tool, and error entries.
Provider-visible thinking is enabled by default. `CmdOrCtrl+Shift+H` toggles
its visibility; encrypted reasoning is never shown. Thinking starts expanded
while streaming and collapses when finished unless explicitly opened.
Click a thinking or tool header to expand/collapse that entry without
submitting or changing the composer. Tools start collapsed; expanded results
include bounded output, with Before/After snippets for successful edits and
written content for successful file writes. These are tool-input previews,
not reconstructed file diffs. Empty Enter toggles a visible entry, except
when an idle retained queue needs retry. Drag-selection and copy still work;
file and web links keep their Cmd/Ctrl-click behavior.
Resume paints stored messages into that transcript. Scroll position, fold
choices, and pending tool widgets are not restored from session JSONL.

MCP is a stdio client, not a plugin surface. Servers come from the user-owned
`~/.termina/agent/mcp.json`. The kernel does not execute project-owned MCP
configuration. It spawns user servers at process start, lists tools once,
prefixes names `mcp_<server>_<tool>`, and freezes a bounded server catalog
(32 tools, 64 KiB of definitions) for that session. Server schemas are not
sent in the provider tool prefix. When a catalog is available, the prefix
contains only `search_mcp_tools` and `call_mcp_tool` alongside the built-ins.
Search returns up to two complete schemas per page; an empty query browses,
and `next_offset` continues with the same query. Calls pass the discovered
name and argument object through the existing MCP transport. Discovery never
changes the tool prefix: schemas enter ordinary conversation history only
when requested. This saves initial context but adds discovery turns; it does
not imply a measured reduction in provider-billed tokens.
`/clear` reconnects and is the boundary for catalog changes. The same client also speaks Streamable HTTP and SSE
when `mcp.json` lists a `url` (`type: "http"` or `"sse"`, https only).
A marketplace, hot-reload, MCP OAuth, and project-owned MCP config stay
out.
