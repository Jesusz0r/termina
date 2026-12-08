(() => {
  const pairView = document.getElementById("pair-view");
  const appView = document.getElementById("app-view");
  const pairForm = document.getElementById("pair-form");
  const pairCode = document.getElementById("pair-code");
  const pairError = document.getElementById("pair-error");
  const projectsEl = document.getElementById("projects");
  const detailEl = document.getElementById("detail");
  const connEl = document.getElementById("conn");
  const logoutBtn = document.getElementById("logout");

  let selectedTerminalId = null;
  let sse = null;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  async function postJson(url, body) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) showPair();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  function closeSse() {
    if (sse) {
      sse.close();
      sse = null;
    }
  }

  function showPair() {
    closeSse();
    selectedTerminalId = null;
    appView.hidden = true;
    detailEl.hidden = true;
    logoutBtn.hidden = true;
    pairView.hidden = false;
    connEl.textContent = "Unpaired";
  }

  function renderAttention(data) {
    projectsEl.replaceChildren();
    const byProject = new Map();
    for (const p of data.projects || []) byProject.set(p.projectId, []);
    for (const t of data.terminals || []) {
      if (!byProject.has(t.projectId)) byProject.set(t.projectId, []);
      byProject.get(t.projectId).push(t);
    }
    for (const p of data.projects || []) {
      const card = el("div", "card");
      card.appendChild(el("h2", "", `${p.name} (${p.working} working · ${p.attentionCount} attention)`));
      for (const t of byProject.get(p.projectId) || []) {
        const btn = el("button", "term-btn");
        btn.type = "button";
        const label = t.externalCli ? `${t.terminalId} (${t.externalCli})` : t.terminalId;
        btn.appendChild(el("span", "", label));
        btn.appendChild(el("span", `badge ${t.state}`, t.reason ? `${t.state}: ${t.reason}` : t.state));
        btn.addEventListener("click", () => {
          selectedTerminalId = t.terminalId;
          void loadSummary(t.terminalId);
        });
        card.appendChild(btn);
      }
      projectsEl.appendChild(card);
    }
    if ((data.projects || []).length === 0) {
      projectsEl.appendChild(el("div", "card muted", "No open projects."));
    }
    if (selectedTerminalId) void loadSummary(selectedTerminalId);
  }

  async function loadSummary(terminalId) {
    const res = await fetch(`/api/terminals/${encodeURIComponent(terminalId)}/summary`);
    if (res.status === 401) {
      showPair();
      return;
    }
    if (!res.ok) {
      detailEl.hidden = true;
      return;
    }
    const s = await res.json();
    detailEl.replaceChildren();
    detailEl.hidden = false;
    detailEl.appendChild(el("h2", "", `${s.projectName} · ${s.terminalId}`));
    detailEl.appendChild(el("p", "muted", `State: ${s.state}${s.reason ? ` (${s.reason})` : ""} · Verify: ${s.verify.state}`));

    if (s.intervention) {
      const box = el("div", "card");
      box.appendChild(el("h3", "", s.intervention.promptSummary || "Permission requested"));
      if (s.intervention.resolvableRemotely && Array.isArray(s.intervention.choices) && s.intervention.choices.length > 0) {
        const row = el("div", "row");
        for (const choice of s.intervention.choices) {
          const btn = el("button", "", choice.label);
          btn.type = "button";
          btn.addEventListener("click", () => {
            btn.disabled = true;
            void postJson(`/api/interventions/${encodeURIComponent(s.intervention.requestId)}/resolve`, {
              terminalId: s.terminalId,
              generation: s.generation,
              command: choice.command,
            }).catch((err) => {
              box.appendChild(el("p", "err", err.message));
              btn.disabled = false;
            });
          });
          row.appendChild(btn);
        }
        box.appendChild(row);
      } else {
        box.appendChild(el("p", "muted", "External CLI prompt: inspect summary only; answer in the desktop terminal."));
      }
      detailEl.appendChild(box);
    }

    if (s.type === "agent") {
      const verifyRow = el("div", "row");
      const verifyBtn = el("button", "", "Run Verify");
      verifyBtn.type = "button";
      verifyBtn.disabled = s.verify.state === "running";
      verifyBtn.addEventListener("click", () => {
        verifyBtn.disabled = true;
        void postJson(`/api/terminals/${encodeURIComponent(s.terminalId)}/verify`, {})
          .catch((err) => detailEl.appendChild(el("p", "err", err.message)));
      });
      verifyRow.appendChild(verifyBtn);
      detailEl.appendChild(verifyRow);

      const promptForm = el("form", "stack");
      const textarea = document.createElement("textarea");
      textarea.placeholder = s.state === "idle" ? "Send a prompt when ready…" : "Prompting is available when the agent is idle.";
      textarea.disabled = s.state !== "idle";
      const sendBtn = el("button", "primary", "Send prompt");
      sendBtn.type = "submit";
      sendBtn.disabled = s.state !== "idle";
      promptForm.addEventListener("submit", (e) => {
        e.preventDefault();
        const text = textarea.value.trim();
        if (!text) return;
        sendBtn.disabled = true;
        void postJson(`/api/terminals/${encodeURIComponent(s.terminalId)}/prompt`, {
          generation: s.generation,
          text,
        }).then(() => {
          textarea.value = "";
        }).catch((err) => {
          detailEl.appendChild(el("p", "err", err.message));
          sendBtn.disabled = false;
        });
      });
      promptForm.append(textarea, sendBtn);
      detailEl.appendChild(promptForm);
    }

    if (Array.isArray(s.modifiedFiles) && s.modifiedFiles.length > 0) {
      detailEl.appendChild(el("h3", "", "Modified files"));
      const ul = document.createElement("ul");
      for (const f of s.modifiedFiles) ul.appendChild(el("li", "", `${f.status}: ${f.relPath}`));
      detailEl.appendChild(ul);
    }

    if (Array.isArray(s.recentTimeline) && s.recentTimeline.length > 0) {
      detailEl.appendChild(el("h3", "", "Recent steps"));
      const ul = document.createElement("ul");
      for (const step of s.recentTimeline) {
        const label = [step.t, step.toolName, step.relPath].filter(Boolean).join(" · ");
        ul.appendChild(el("li", "", label));
      }
      detailEl.appendChild(ul);
    }
  }

  function startApp() {
    pairView.hidden = true;
    appView.hidden = false;
    logoutBtn.hidden = false;
    connEl.textContent = "Live";
    closeSse();
    sse = new EventSource("/api/events");
    sse.addEventListener("attention", (ev) => {
      try {
        renderAttention(JSON.parse(ev.data));
      } catch {}
    });
    sse.onerror = () => {
      connEl.textContent = "Reconnecting…";
    };
    sse.onopen = () => {
      connEl.textContent = "Live";
    };
  }

  pairForm.addEventListener("submit", (e) => {
    e.preventDefault();
    pairError.hidden = true;
    void postJson("/api/pair", { code: pairCode.value })
      .then(() => fetch("/api/attention"))
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error("Could not load"))))
      .then((data) => {
        pairCode.value = "";
        renderAttention(data);
        startApp();
      })
      .catch((err) => {
        pairError.textContent = err.message;
        pairError.hidden = false;
      });
  });

  logoutBtn.addEventListener("click", () => {
    void postJson("/api/logout", {}).finally(() => showPair());
  });

  void fetch("/api/attention").then((res) => {
    if (res.status === 401) {
      showPair();
      return null;
    }
    return res.json();
  }).then((data) => {
    if (!data) return;
    renderAttention(data);
    startApp();
  }).catch(() => {
    connEl.textContent = "Offline";
  });
})();
