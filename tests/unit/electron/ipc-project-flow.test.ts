import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/** Frame shape for the renderer-capability executable model. */
interface ProbeFrame {
  processId: number;
  routingId: number;
  top?: ProbeFrame;
}

interface ProbeSenderEvent {
  sender: unknown;
  senderFrame?: ProbeFrame;
}

interface ProbeCapability {
  windowGeneration: number;
  rendererGeneration: number;
  loadGeneration: number;
  nonce: string;
  processId: number;
  frameRoutingId: number;
}

interface ProbeProjectEvent {
  type: string;
  projectId: string;
  epoch: number;
}

describe("IPC Capability & Project Flow Security Invariants", () => {
  it("enforces renderer capability, project activation, and terminal restoration fences", async () => {
/**
 * Deterministic source-level probes for the renderer capability and project
 * activation fences. The real Electron multiproject suite covers the public
 * UI path; this probe covers adversarial sender shapes and the async reorder
 * contract without needing a live display server.
 */

const main = readFileSync(new URL("../../../electron/main.ts", import.meta.url), "utf8");
const windowChrome = readFileSync(new URL("../../../electron/window-chrome.ts", import.meta.url), "utf8");
const rosterStore = readFileSync(new URL("../../../electron/roster-store.ts", import.meta.url), "utf8");
const preload = readFileSync(new URL("../../../electron/preload.ts", import.meta.url), "utf8");
const renderer = readFileSync(new URL("../../../src/main.ts", import.meta.url), "utf8");
const rendererState = readFileSync(new URL("../../../src/worldline-project-state.ts", import.meta.url), "utf8");
const types = readFileSync(new URL("../../../shared/types.ts", import.meta.url), "utf8");

const checks: string[] = [];
function check(name: string, value: unknown) {
  assert.equal(Boolean(value), true, name);
  checks.push(name);
}

// Every invoke registration in registerIpc uses the local authorized facade;
// only handleIpc itself is allowed to call the Electron primitive.
check("all invoke handlers route through the capability wrapper", (main.match(/ipcMain\.handle\(/g) ?? []).length > 0
  && (main.match(/electronIpcMain\.handle\(/g) ?? []).length === 1
  && main.includes("const capability = args.pop()")
  && main.includes("if (!this.isTrustedRenderer(event, capability))"));
check("stale document invokes fail closed without throwing", main.includes("if (this.isStaleRendererDocument(capability)) return")
  && main.includes("private isStaleRendererDocument(")
  && main.includes("throw new Error(\"unauthorized renderer\")"));
check("sender WebContents and main-frame identity are checked", main.includes("event.sender !== win.webContents")
  && main.includes("frame.processId === mainFrame.processId")
  && main.includes("frame.routingId === mainFrame.routingId"));
check("capability issuance is bound to the trusted app origin", main.includes("trustedRendererProtocol")
  && main.includes("isTrustedRendererUrl")
  && main.includes('win.webContents.on("will-frame-navigate"')
  && main.includes('win.webContents.on("will-navigate"')
  && main.includes('win.webContents.on("will-redirect"')
  && main.includes("attachAppWindowSecurity(win)")
  && windowChrome.includes("setWindowOpenHandler")
  && main.includes("event.preventDefault()"));
check("stale, replaced, and crashed documents fail closed", main.includes("win.webContents.isCrashed()")
  && main.includes("this.rendererAwaitingNewFrame")
  && main.includes("capability.windowGeneration === current.windowGeneration")
  && main.includes("capability.rendererGeneration === current.rendererGeneration")
  && main.includes("capability.loadGeneration === current.loadGeneration")
  && main.includes("capability.nonce === current.nonce"));
check("preload cannot mint a capability", preload.includes('sendSync("renderer:capability")')
  && preload.includes("...args, rendererCapability")
  && preload.includes("if (rendererCapability) contextBridge.exposeInMainWorld")
  && preload.includes("ipcRenderer.send(\"pty:ack\", payload)"));

// Keep a small executable model beside the source assertions. It exercises
// the exact malicious/stale classes the production predicate must reject.
const webContents = {};
const mainFrame: ProbeFrame = { processId: 41, routingId: 7 };
mainFrame.top = mainFrame;
const current: ProbeCapability = {
  windowGeneration: 3,
  rendererGeneration: 8,
  loadGeneration: 12,
  nonce: "document-nonce-8",
  processId: 41,
  frameRoutingId: 7,
};
const accepted = (event: ProbeSenderEvent, capability: ProbeCapability, state: ProbeCapability = current, crashed = false) => !crashed
  && event.sender === webContents
  && event.senderFrame?.processId === mainFrame.processId
  && event.senderFrame?.routingId === mainFrame.routingId
  && event.senderFrame?.top
  && event.senderFrame.top.processId === mainFrame.processId
  && event.senderFrame.top.routingId === mainFrame.routingId
  && capability.windowGeneration === state.windowGeneration
  && capability.rendererGeneration === state.rendererGeneration
  && capability.loadGeneration === state.loadGeneration
  && capability.nonce === state.nonce
  && capability.processId === state.processId
  && capability.frameRoutingId === state.frameRoutingId;
const validEvent = { sender: webContents, senderFrame: mainFrame };
const validCapability = { ...current };
check("legitimate current main-frame capability is accepted", accepted(validEvent, validCapability));
check("foreign WebContents is rejected", !accepted({ ...validEvent, sender: {} }, validCapability));
check("subframe is rejected", !accepted({ ...validEvent, senderFrame: { processId: 41, routingId: 8 } }, validCapability));
check("frame with a foreign top is rejected", !accepted({ ...validEvent, senderFrame: { processId: 41, routingId: 7, top: { processId: 41, routingId: 9 } } }, validCapability));
check("crashed WebContents is rejected", !accepted(validEvent, validCapability, current, true));
check("stale document generation is rejected", !accepted(validEvent, { ...validCapability, rendererGeneration: 7 }));
check("stale document nonce is rejected", !accepted(validEvent, { ...validCapability, nonce: "old-document" }));
check("replaced frame is rejected", !accepted(validEvent, { ...validCapability, frameRoutingId: 6 }));

const trustedFile = "file:///app/dist-renderer/index.html";
const trustedHttp = "http://127.0.0.1:5173";
const appUrl = (value: string, expected: string) => {
  try {
    const actual = new URL(value);
    const target = new URL(expected);
    return actual.protocol === target.protocol
      && (actual.protocol === "file:" ? actual.pathname === target.pathname : actual.origin === target.origin);
  } catch {
    return false;
  }
};
check("foreign file/http origins are rejected by the URL model", !appUrl("file:///tmp/evil.html", trustedFile)
  && !appUrl("https://attacker.example/", trustedHttp)
  && appUrl(trustedFile, trustedFile)
  && appUrl(`${trustedHttp}/assets/index.js`, trustedHttp));

// Exercise the ordering contract as a real async reorder: activation starts,
// yields at its auth lookup, then close claims a newer action/epoch. The old
// activation is not allowed to publish a folder event after close.
const activationCloseProbe = async () => {
  let action = 0;
  let epoch = 0;
  let active: string | null = "nested";
  const events: ProbeProjectEvent[] = [];
  const activate = async (projectId: string) => {
    const myAction = ++action;
    const myEpoch = ++epoch;
    active = projectId;
    await Promise.resolve();
    if (active === projectId && action === myAction && epoch === myEpoch) {
      events.push({ type: "folder:opened", projectId, epoch: myEpoch });
    }
  };
  const close = async (projectId: string) => {
    const myAction = ++action;
    const myEpoch = ++epoch;
    await Promise.resolve();
    if (active === projectId && action === myAction && epoch === myEpoch) active = null;
    events.push({ type: "project:closed", projectId, epoch: myEpoch });
  };
  await Promise.all([activate("nested"), close("nested")]);
  return { active, events };
};
const activationCloseResult = await activationCloseProbe();
check("activation-close reorder suppresses stale folder publication", activationCloseResult.active === null
  && activationCloseResult.events.filter((event) => event.type === "folder:opened").length === 0
  && activationCloseResult.events.some((event) => event.type === "project:closed"));

// An open-by-path request reserves its action before canonicalization. If a
// newer activation wins while that lookup yields, the stale open must not
// reactivate an already-open project when the path resolves.
const staleOpenProbe = async () => {
  let action = 0;
  let active = "A";
  const openExisting = async () => {
    const openAction = ++action;
    await Promise.resolve();
    if (action === openAction) active = "A";
  };
  const activateNewer = async () => {
    active = "B";
    ++action;
  };
  await Promise.all([openExisting(), activateNewer()]);
  return active;
};
check("stale open-by-path cannot reclaim a newer activation", (await staleOpenProbe()) === "B"
  && main.includes("expectedSelectionAction")
  && main.includes("activateProject(existing.id, rendererTarget, selectionAction)"));

const closeCoalesceProbe = async () => {
  let pending: Promise<{ ok: boolean }> | null = null;
  let confirmations = 0;
  let teardowns = 0;
  const close = () => {
    if (pending) return pending;
    pending = (async () => {
      confirmations++;
      await Promise.resolve();
      teardowns++;
      return { ok: true };
    })();
    return pending;
  };
  const [first, second] = await Promise.all([close(), close()]);
  return { first, second, confirmations, teardowns };
};
const closeCoalesceResult = await closeCoalesceProbe();
check("concurrent close calls coalesce one confirmation and teardown", closeCoalesceResult.first === closeCoalesceResult.second
  && closeCoalesceResult.confirmations === 1 && closeCoalesceResult.teardowns === 1
  && main.includes("projectClosePromises") && main.includes("closeProjectOnce"));
check("reload hydration carries evidence and main-owned terminal state", main.includes("listWithEvidence")
  && main.includes("modified: [...t.modified.values()]")
  && main.includes("recorderState: t.recorderState")
  && rendererState.includes("export function applyInstanceSummary")
  && rendererState.includes("pane.modified = summary.modified")
  && rendererState.includes("pane.recorderState = summary.recorderState")
  && rendererState.includes("pane.recorderDetail = summary.recorderDetail ?? null")
  && rendererState.includes("pane.verify = summary.verify ??")
  && renderer.includes("applyInstanceSummary(pane, inst,")
  && types.includes("modified: ModifiedFile[]")
  && types.includes("recorderState: RecorderState")
  && types.includes("evidence?: EvidenceSummary"));

// A replacement project may already be in the map while still restoring its
// workspace. Closing the old active project must not strand that replacement
// with no folder push when its open finally becomes ready.
const replacementOpenProbe = async () => {
  let action = 0;
  let epoch = 0;
  let active = "A";
  const events: ProbeProjectEvent[] = [];
  const openB = async () => {
    const openingAction = ++action;
    await Promise.resolve();
    active = active === "B" ? active : "B";
    if (active === "B" && openingAction !== action) {
      events.push({ type: "folder:opened", projectId: "B", epoch });
    }
  };
  const closeA = async () => {
    ++action;
    ++epoch;
    active = "B";
    events.push({ type: "project:closed", projectId: "A", epoch });
    await Promise.resolve();
  };
  await Promise.all([openB(), closeA()]);
  return { active, events };
};
const replacementOpenResult = await replacementOpenProbe();
check("close-to-opening replacement receives a ready folder push", replacementOpenResult.active === "B"
  && replacementOpenResult.events.some((event) => event.type === "project:closed" && event.projectId === "A")
  && replacementOpenResult.events.some((event) => event.type === "folder:opened" && event.projectId === "B"));

// Async project activation must re-check the action/epoch after auth I/O, and
// the renderer must carry the same epoch watermark through close events.
check("folder pushes carry an activation epoch and re-check after auth I/O", main.includes("activationGeneration")
  && main.includes("this.projectSelectionAction === selectionAction")
  && main.includes("const needsLogin = await this.agentNeedsLogin()")
  && main.includes("if (!current()) return null")
  && main.includes("const folder: FolderOpenedPayload = { cwd, projectId, workspaceId, activationGeneration, needsLogin,")
  && main.includes("projectRoot: project.cwd, primaryWorkspaceId: primary.id")
  && main.includes('this.send("folder:opened", folder, rendererTarget)')
  && main.includes("return folder;"));
check("activation replies carry the same authoritative context as pushes", main.includes("return folder ? { ok: true, folder } : { ok: false }")
  && types.includes("Promise<ProjectActivateResult>")
  && renderer.includes("applyFolder: applyFolderOpened")
  && renderer.includes("appliedProjectFolder?.activationGeneration === e.activationGeneration"));
check("close pushes advance the stale-event watermark", main.includes('this.send("project:closed", { projectId, activationGeneration: nextActivationGeneration }, rendererTarget)')
  && renderer.includes("latestProjectActivationGeneration")
  && renderer.includes("e.activationGeneration < latestProjectActivationGeneration"));
check("shared project contracts expose activation generations", types.includes("interface RendererIpcCapability")
  && types.includes("activationGeneration: number"));

// An existing empty roster means the user closed the project's last terminal;
// only a missing roster gets a first-launch default. Every restore is bound to
// its project before createTerminal crosses asynchronous setup.
check("empty terminal rosters survive restart", rosterStore.includes("{ exists: boolean; entries: TerminalRosterEntry[]; setAside?: string }")
  && main.includes("if (!loaded.exists)")
  && main.includes("empty roster is the durable result"));
check("restored terminals bind to their source project", main.includes("projectId: project.id")
  && main.includes("workspaceId: this.primaryWorkspace(project)?.id"));

// Closing is durable before PTY exit, and neither main nor a stale queued push
// may advertise the closing process as a live pane.
check("terminal close persists before process exit", main.includes("saveTerminalRoster excludes the now-closed live instance")
  && main.includes("!inst?.persist || inst.closed")
  && main.includes("this.saveTerminalRoster(owner)"));
check("closing terminals cannot be rehydrated", main.includes("filter((t) => !t.closed)")
  && renderer.includes("closingPanes.set(instanceId, { generation: terminalGeneration })")
  && renderer.includes("instance.generation > fence.generation")
  && renderer.includes("if (liveIds.has(id)) continue"));

check("project close and quit share the unsaved-buffer gate", main.includes("async confirmClose(projectId?: string)")
  && main.includes("await this.confirmUnsavedEditorBuffers(projectId)")
  && main.includes("if (!unsaved.ok) return false;")
  && main.includes("if (projectId && !(await this.confirmCloseConsequences(projectId))) return false")
  && main.includes("if (!(await this.confirmClose(projectId)))")
  && main.includes(".confirmClose()")
  && main.includes('this.send("editor:unsaved-confirm"')
  && renderer.includes("confirmUnsavedEditors(projectId)")
  && renderer.includes("editor.hasDirtyModels()")
  && renderer.includes("editor.flushAll()")
  && preload.includes("onUnsavedConfirm")
  && types.includes("onUnsavedConfirm")
  && main.includes("const dispatchWriter = `dispatch:${ownerId}`")
  && main.includes("acquireWriteLease(ownerWs.id, dispatchWriter")
  && main.includes("flushDirtyModels(dispatchWriter, ownerWs.id")
  && main.includes("const flush = await this.flushDirtyModels(leaseRequester, ws.id"));

assert.equal(checks.length, 29);

  });

  it("preserves trusted capability across renderer-initiated reloads without weakening fencing", () => {
    const main = readFileSync(new URL("../../../electron/main.ts", import.meta.url), "utf8");
    const slice = (startMarker: string, endMarker: string) => {
      const start = main.indexOf(startMarker);
      const end = main.indexOf(endMarker, start);
      assert.ok(start >= 0 && end > start, `missing block: ${startMarker}`);
      return main.slice(start, end);
    };

    const willFrameNavigate = slice('win.webContents.on("will-frame-navigate"', 'win.webContents.on("will-navigate"');
    const willNavigate = slice('win.webContents.on("will-navigate"', 'win.webContents.on("will-redirect"');
    const willRedirect = slice('win.webContents.on("will-redirect"', 'win.webContents.on("did-start-navigation"');
    const didNavigate = slice('win.webContents.on("did-navigate"', 'win.webContents.on("did-frame-finish-load"');

    for (const [name, listener] of [
      ["will-frame-navigate", willFrameNavigate],
      ["will-navigate", willNavigate],
      ["will-redirect", willRedirect],
    ] as const) {
      assert.match(
        listener,
        /if \(!this\.rendererAwaitingNewFrame && !this\.rendererLoadPending\)/,
        `${name} must not clobber a navigation already advanced by did-start-navigation`,
      );
      assert.match(listener, /preventDefault\(\)/, `${name} keeps foreign navigation prevention`);
    }

    assert.match(didNavigate, /this\.isTrustedRendererUrl\(url\)/);
    assert.match(didNavigate, /this\.isTrustedRendererUrl\(mainFrameUrl\)/);
    assert.match(didNavigate, /this\.rendererCrashedFrame/);
    assert.match(didNavigate, /this\.rendererAwaitingNewFrame/);
    assert.match(didNavigate, /this\.rendererLoadPending/);
    assert.doesNotMatch(didNavigate, /rendererReady\s*=\s*true|rendererLoadPending\s*=\s*false|rendererPendingLoad\s*=\s*null/);
  });
});
