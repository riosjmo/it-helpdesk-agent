// Chat UI. Plain JavaScript, no framework.
//
// Security note: all server data (including model output) is inserted with
// textContent, never innerHTML, so it can't inject markup or scripts.

const $ = (id) => document.getElementById(id);
const els = {
  messages: $("messages"),
  form: $("composer"),
  input: $("input"),
  send: $("send"),
  reset: $("reset"),
  escalate: $("escalate"),
  triage: $("triage"),
  facts: $("facts"),
  tickets: $("tickets"),
};

const LABELS = {
  name: "Name",
  device: "Device",
  os: "OS",
  queued: "Queued",
  open: "Open",
  assigned: "Assigned",
  in_progress: "In progress",
  failed: "Failed",
};
const FINAL_STATUSES = ["in_progress", "failed"];
let pollTimer = null;

async function api(path, body) {
  const res = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// ---------- Rendering ----------

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function addMessage(role, content) {
  els.messages.append(el("li", content, `msg ${role}`));
  els.messages.lastChild.scrollIntoView({ block: "end" });
}

function renderList(container, pairs, emptyText) {
  container.replaceChildren();
  if (pairs.length === 0) {
    container.append(el("dd", emptyText, "empty"));
    return;
  }
  for (const [label, value] of pairs) {
    container.append(el("dt", label), el("dd", value));
  }
}

function render(state) {
  els.messages.replaceChildren();
  if (state.messages.length === 0) {
    addMessage("assistant", "Hi! What IT problem can I help you with today?");
  }
  for (const m of state.messages) addMessage(m.role, m.content);

  const t = state.triage;
  renderList(
    els.triage,
    t
      ? [
          ["Category", t.category.replace("_", " ")],
          ["Urgency", t.urgency],
          ["Self-serviceable", t.selfServiceable ? "Yes" : "No"],
          ["Why", t.reason],
        ]
      : [],
    "Nothing yet.",
  );

  renderList(
    els.facts,
    Object.entries(state.facts).map(([k, v]) => [LABELS[k] || k, v]),
    "Nothing yet.",
  );

  els.tickets.replaceChildren();
  if (state.tickets.length === 0) els.tickets.append(el("li", "No tickets.", "empty"));
  for (const ticket of state.tickets) {
    const li = el("li");
    li.append(
      el("strong", `${ticket.team || "Routing…"} · ${LABELS[ticket.status] || ticket.status}`),
      el("span", `${ticket.category.replace("_", " ")}, ${ticket.urgency} urgency`, "meta"),
      el("p", ticket.summary || "Writing summary…"),
    );
    els.tickets.append(li);
  }

  // One ticket per conversation; recommended when triage says so.
  const hasUserMessage = state.messages.some((m) => m.role === "user");
  els.escalate.disabled = !hasUserMessage || Boolean(state.currentTicketId);
  els.escalate.classList.toggle("recommended", Boolean(t && t.escalate && !state.currentTicketId));

  // Keep polling while any ticket is still moving through the Workflow.
  clearTimeout(pollTimer);
  if (state.tickets.some((tk) => !FINAL_STATUSES.includes(tk.status))) {
    pollTimer = setTimeout(refresh, 5000);
  }
}

async function refresh() {
  try {
    render(await api("/api/state"));
  } catch (err) {
    addMessage("error", err.message);
  }
}

function setBusy(busy) {
  els.send.disabled = busy;
  els.input.disabled = busy;
  els.send.textContent = busy ? "Thinking…" : "Send";
}

// ---------- Events ----------

els.form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const message = els.input.value.trim();
  if (!message) return;
  addMessage("user", message);
  els.input.value = "";
  setBusy(true);
  try {
    const result = await api("/api/chat", { message });
    render(result.state);
  } catch (err) {
    addMessage("error", err.message);
  } finally {
    setBusy(false);
    els.input.focus();
  }
});

els.input.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    els.form.requestSubmit();
  }
});

els.escalate.addEventListener("click", async () => {
  els.escalate.disabled = true;
  try {
    render(await api("/api/escalate", {}));
  } catch (err) {
    addMessage("error", err.message);
    els.escalate.disabled = false;
  }
});

els.reset.addEventListener("click", async () => {
  try {
    render(await api("/api/reset", {}));
  } catch (err) {
    addMessage("error", err.message);
  }
});

refresh();
