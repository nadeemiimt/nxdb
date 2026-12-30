const els = {
  customer: document.getElementById("customer"),
  livePlan: document.getElementById("live-plan"),
  liveStatus: document.getElementById("live-status"),
  liveUpdated: document.getElementById("live-updated"),
  betaPlan: document.getElementById("beta-plan"),
  factText: document.getElementById("fact-text"),
  saveFact: document.getElementById("save-fact"),
  saveMulti: document.getElementById("save-multi"),
  agentFacts: document.getElementById("agent-facts"),
  agentResult: document.getElementById("agent-result"),
  agentResultTitle: document.getElementById("agent-result-title"),
  agentResultBody: document.getElementById("agent-result-body"),
  liveHeading: document.getElementById("live-heading"),
  offMemories: document.getElementById("off-memories"),
  onMemories: document.getElementById("on-memories"),
  retirements: document.getElementById("retirements"),
  answers: document.getElementById("answers"),
  answerOff: document.getElementById("answer-off"),
  answerOn: document.getElementById("answer-on"),
  offText: document.getElementById("off-text"),
  onText: document.getElementById("on-text"),
  offMeta: document.getElementById("off-meta"),
  onMeta: document.getElementById("on-meta"),
  onReason: document.getElementById("on-reason"),
  onReasonText: document.getElementById("on-reason-text"),
  status: document.getElementById("status"),
  form: document.getElementById("ask-form"),
  question: document.getElementById("question"),
  reset: document.getElementById("reset"),
  unavailable: document.getElementById("unavailable"),
  databaseFeed: document.getElementById("database-feed"),
  pipelineHint: document.getElementById("pipeline-hint"),
  pipelineSteps: document.getElementById("pipeline-steps"),
};

let currentDatabase = "postgres";
let animationToken = 0;

const PIPELINE_DEFAULTS = {
  write: {
    title: "Write goes to the database",
    detail: "Waiting for a plan change.",
  },
  stored: {
    title: "The record is stored",
    detail: "Waiting for the live record.",
  },
  change: {
    title: "The change is noticed",
    detail: "Notify or poll, depending on the database.",
  },
  memory: {
    title: "Memory is refreshed or retired",
    detail: "Rowtruth updates linked memory before the answer.",
  },
  answer: {
    title: "The agent answers",
    detail: "Tool off can stay stale. Tool on reads live.",
  },
};

function setStatus(message) {
  els.status.textContent = message;
}

function setBusy(busy) {
  for (const button of document.querySelectorAll("button")) {
    button.disabled = busy;
  }
}

async function api(path, options) {
  const response = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  const body = await response.json();
  if (!response.ok) {
    throw new Error(body.error || "Request failed");
  }
  return body;
}

function selectedCustomers(name) {
  return [...document.querySelectorAll(`input[name="${name}"]:checked`)].map(
    (input) => input.value,
  );
}

function customersFromChoice(choice) {
  return choice === "both" ? ["acme", "beta"] : [choice];
}

function renderFacts(list, facts) {
  list.replaceChildren();
  if (!facts.length) {
    const empty = document.createElement("li");
    empty.textContent = "No facts stored.";
    list.append(empty);
    return;
  }
  for (const fact of facts) {
    const item = document.createElement("li");
    const pill = document.createElement("span");
    pill.className = `status-pill ${fact.status}`;
    pill.textContent = fact.status;
    const text = document.createElement("div");
    text.textContent = fact.text;
    const meta = document.createElement("div");
    meta.textContent = `Tied to ${fact.customers.join(", ") || "no row"}`;
    item.append(pill, text, meta);
    if (fact.retireReason) {
      const reason = document.createElement("div");
      reason.textContent = fact.retireReason;
      item.append(reason);
    }
    list.append(item);
  }
}

function showResult(title, lines) {
  els.agentResult.hidden = false;
  els.agentResultTitle.textContent = title;
  els.agentResultBody.replaceChildren();
  for (const line of lines) {
    const p = document.createElement("p");
    p.textContent = line;
    els.agentResultBody.append(p);
  }
}

function factLines(facts, empty) {
  if (!facts.length) {
    return [empty];
  }
  return facts.map((fact) => {
    const reason = fact.retireReason ? ` Reason: ${fact.retireReason}` : "";
    return `${fact.status}: ${fact.text} (${fact.customers.join(", ")}).${reason}`;
  });
}

function renderMemories(list, memories) {
  list.replaceChildren();
  if (!memories.length) {
    const empty = document.createElement("li");
    empty.textContent = "No memories stored.";
    list.append(empty);
    return;
  }
  for (const memory of memories) {
    const item = document.createElement("li");
    const pill = document.createElement("span");
    pill.className = `status-pill ${memory.status}`;
    pill.textContent = memory.status;
    const text = document.createElement("div");
    text.textContent = memory.text;
    item.append(pill, text);
    if (memory.retireReason) {
      const reason = document.createElement("div");
      reason.textContent = memory.retireReason;
      item.append(reason);
    }
    list.append(item);
  }
}

function renderDatabases(state) {
  currentDatabase = state.database;
  for (const button of document.querySelectorAll("[data-database]")) {
    const selected = button.dataset.database === state.database;
    button.setAttribute("aria-pressed", selected ? "true" : "false");
    const info = (state.databases || []).find(
      (entry) => entry.id === button.dataset.database,
    );
    button.classList.toggle("down", Boolean(info && !info.available));
  }
}

function renderState(state) {
  renderDatabases(state);
  els.liveHeading.textContent = `Current plan in ${state.databaseLabel}`;
  els.databaseFeed.textContent = state.changeSummary;
  els.customer.textContent = state.customerId;
  els.livePlan.textContent = state.livePlan ?? "none";
  els.liveStatus.textContent = state.liveStatus ?? "none";
  els.liveUpdated.textContent = state.liveUpdatedAt ?? "none";
  const beta = (state.records || []).find((record) => record.customerId === "beta");
  els.betaPlan.textContent = beta?.plan ?? "none";
  renderMemories(els.offMemories, state.toolOffMemories);
  renderMemories(els.onMemories, state.toolOnMemories);
  renderFacts(els.agentFacts, state.agentFacts || []);

  const unavailable = !state.available;
  els.unavailable.hidden = !unavailable;
  els.unavailable.textContent = unavailable
    ? state.unavailableReason || `${state.databaseLabel} is not running.`
    : "";
  els.pipelineHint.textContent = unavailable
    ? `${state.databaseLabel} is not running, so the demo will not invent a result.`
    : state.changeSummary;

  els.retirements.replaceChildren();
  if (state.retirements.length) {
    const heading = document.createElement("h3");
    heading.textContent = "Recorded retirements";
    els.retirements.append(heading);
    for (const retirement of state.retirements) {
      const p = document.createElement("p");
      p.textContent = retirement.reason;
      els.retirements.append(p);
    }
  }

  if (state.pipeline?.length) {
    void playPipeline(state.pipeline);
  } else if (!unavailable) {
    resetPipeline();
  }
}

function renderAnswers(answers, databaseLabel) {
  els.answers.hidden = false;
  els.answerOff.hidden = true;
  els.answerOn.hidden = true;
  els.onReason.hidden = true;

  for (const answer of answers) {
    if (answer.mode === "off") {
      els.answerOff.hidden = false;
      els.answerOff.classList.toggle("stale", answer.stale);
      els.answerOff.classList.toggle("fresh", !answer.stale);
      els.offText.textContent = answer.answer;
      els.offMeta.textContent = answer.stale
        ? `Source: stored memory. This answer does not match the live ${databaseLabel} plan.`
        : "Source: stored memory.";
    }
    if (answer.mode === "on") {
      els.answerOn.hidden = false;
      els.answerOn.classList.toggle("stale", answer.stale);
      els.answerOn.classList.toggle("fresh", !answer.stale);
      els.onText.textContent = answer.answer;
      const liveBits = [
        "Source: live subscriptions record",
        answer.livePlan ? `live plan ${answer.livePlan}` : null,
        answer.liveReadAt ? `read at ${answer.liveReadAt}` : null,
      ].filter(Boolean);
      els.onMeta.textContent = liveBits.join(" · ");
      if (answer.retirements.length) {
        els.onReason.hidden = false;
        els.onReasonText.textContent = answer.retirements
          .map((retirement) => retirement.reason)
          .join(" ");
      }
    }
  }
}

function restorePipelineCopy() {
  for (const item of els.pipelineSteps.querySelectorAll("li")) {
    item.classList.remove("active", "done");
    const defaults = PIPELINE_DEFAULTS[item.dataset.step];
    const title = item.querySelector("strong");
    const detail = item.querySelector("p");
    if (defaults && title) {
      title.textContent = defaults.title;
    }
    if (defaults && detail) {
      detail.textContent = defaults.detail;
    }
  }
}

function resetPipeline() {
  animationToken += 1;
  restorePipelineCopy();
}

async function playPipeline(steps) {
  const token = ++animationToken;
  restorePipelineCopy();
  for (const step of steps) {
    if (token !== animationToken) {
      return;
    }
    const item = els.pipelineSteps.querySelector(`[data-step="${step.id}"]`);
    if (!item) {
      continue;
    }
    item.classList.add("active");
    const title = item.querySelector("strong");
    const detail = item.querySelector("p");
    if (title) {
      title.textContent = step.label;
    }
    if (detail) {
      detail.textContent = step.detail;
    }
    await wait(450);
    if (token !== animationToken) {
      return;
    }
    item.classList.remove("active");
    item.classList.add("done");
  }
}

function wait(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function refresh() {
  const state = await api("/api/state");
  renderState(state);
}

document.querySelectorAll("[data-database]").forEach((button) => {
  button.addEventListener("click", async () => {
    setBusy(true);
    setStatus(`Switching to ${button.textContent}…`);
    try {
      const state = await api("/api/database", {
        method: "POST",
        body: JSON.stringify({ database: button.dataset.database }),
      });
      els.answers.hidden = true;
      resetPipeline();
      renderState(state);
      setStatus(
        state.available
          ? `${state.databaseLabel} is selected.`
          : state.unavailableReason,
      );
    } catch (error) {
      setStatus(error.message);
    } finally {
      setBusy(false);
    }
  });
});

document.querySelectorAll("[data-plan]").forEach((button) => {
  button.addEventListener("click", async () => {
    setBusy(true);
    setStatus("Writing the new plan…");
    try {
      const customer = button.dataset.customer || "acme";
      const state = await api("/api/plan", {
        method: "POST",
        body: JSON.stringify({ plan: button.dataset.plan, customer }),
      });
      renderState(state);
      const record = (state.records || []).find(
        (entry) => entry.customerId === customer,
      );
      setStatus(
        `${state.databaseLabel} now has customer ${customer} on the ${record?.plan ?? state.livePlan} plan.`,
      );
    } catch (error) {
      setStatus(error.message);
    } finally {
      setBusy(false);
    }
  });
});

els.form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const mode = new FormData(els.form).get("mode");
  setBusy(true);
  setStatus("Asking the support agent…");
  try {
    const result = await api("/api/ask", {
      method: "POST",
      body: JSON.stringify({
        question: els.question.value,
        mode,
      }),
    });
    renderState(result.state);
    renderAnswers(result.answers, result.state.databaseLabel);
    setStatus("Answered.");
  } catch (error) {
    setStatus(error.message);
  } finally {
    setBusy(false);
  }
});

els.reset.addEventListener("click", async () => {
  setBusy(true);
  setStatus("Resetting the demo…");
  try {
    const state = await api("/api/reset", { method: "POST", body: "{}" });
    renderState(state);
    els.answers.hidden = true;
    els.agentResult.hidden = true;
    resetPipeline();
    setStatus(
      state.available
        ? `Demo reset: customers acme and beta are on the monthly plan in ${state.databaseLabel}.`
        : state.unavailableReason,
    );
  } catch (error) {
    setStatus(error.message);
  } finally {
    setBusy(false);
  }
});

els.saveFact.addEventListener("click", async () => {
  const customers = selectedCustomers("fact-customer");
  if (!customers.length) {
    setStatus("Pick acme, beta, or both before saving a fact.");
    return;
  }
  setBusy(true);
  setStatus("Saving the fact…");
  try {
    const state = await api("/api/fact", {
      method: "POST",
      body: JSON.stringify({ text: els.factText.value, customers }),
    });
    renderState(state);
    showResult("Saved fact", [
      els.factText.value.trim() || "Saved a fact linked to the selected rows.",
      `Linked to ${customers.join(", ")}.`,
    ]);
    setStatus("Fact saved.");
  } catch (error) {
    setStatus(error.message);
  } finally {
    setBusy(false);
  }
});

els.saveMulti.addEventListener("click", async () => {
  setBusy(true);
  setStatus("Saving a two-row memory…");
  try {
    const state = await api("/api/fact/multi", { method: "POST", body: "{}" });
    renderState(state);
    showResult("Two-row memory saved", [
      "One memory now holds a fact for acme and a fact for beta.",
      "Change only one customer, then look up both rows.",
    ]);
    setStatus("Two-row memory saved.");
  } catch (error) {
    setStatus(error.message);
  } finally {
    setBusy(false);
  }
});

document.querySelectorAll("[data-lookup]").forEach((button) => {
  button.addEventListener("click", async () => {
    setBusy(true);
    setStatus("Looking up live facts…");
    try {
      const result = await api("/api/lookup", {
        method: "POST",
        body: JSON.stringify({
          customers: customersFromChoice(button.dataset.lookup),
        }),
      });
      renderState(result.state);
      const lines = [
        ...result.lookup.records.map(
          (record) =>
            `Live ${record.customerId} row ${record.rowId}: plan ${record.plan ?? "none"}, read at ${record.readAt}.`,
        ),
        "Live facts:",
        ...factLines(result.lookup.liveFacts, "No live facts."),
        "Retired facts:",
        ...factLines(result.lookup.retiredFacts, "No retired facts."),
      ];
      showResult("Live fact lookup", lines);
      setStatus("Lookup finished.");
    } catch (error) {
      setStatus(error.message);
    } finally {
      setBusy(false);
    }
  });
});

document.querySelectorAll("[data-freshness]").forEach((button) => {
  button.addEventListener("click", async () => {
    setBusy(true);
    setStatus("Checking freshness…");
    try {
      const result = await api("/api/freshness", {
        method: "POST",
        body: JSON.stringify({
          customers: customersFromChoice(button.dataset.freshness),
        }),
      });
      renderState(result.state);
      const lines = [
        result.freshness.changed
          ? "A linked row changed."
          : "No linked row changed.",
        ...result.freshness.records.map((record) => {
          const reasons = record.retirementReasons.length
            ? ` Reason: ${record.retirementReasons.join(" ")}`
            : "";
          return `${record.customerId} changed: ${record.changed ? "yes" : "no"}. Live plan ${record.plan ?? "none"}.${reasons}`;
        }),
      ];
      showResult("Freshness check", lines);
      setStatus("Freshness check finished.");
    } catch (error) {
      setStatus(error.message);
    } finally {
      setBusy(false);
    }
  });
});

document.querySelectorAll("[data-write-customer]").forEach((button) => {
  button.addEventListener("click", async () => {
    setBusy(true);
    setStatus("Writing the row through Rowtruth…");
    try {
      const result = await api("/api/write", {
        method: "POST",
        body: JSON.stringify({
          customer: button.dataset.writeCustomer,
          plan: button.dataset.writePlan,
        }),
      });
      renderState(result.state);
      const retired = result.receipt.retiredMemories.length
        ? result.receipt.retiredMemories.map(
            (retirement) =>
              `Retired "${retirement.memoryText}": ${retirement.reason}`,
          )
        : ["No memories were retired by this write."];
      showResult("Write receipt", [
        `Customer ${result.receipt.customerId} row ${result.receipt.rowId} is now plan ${result.receipt.plan}.`,
        `Written at ${result.receipt.writtenAt}.`,
        ...retired,
      ]);
      setStatus("Write receipt ready.");
    } catch (error) {
      setStatus(error.message);
    } finally {
      setBusy(false);
    }
  });
});

function renderMulti(state) {
  const status = document.getElementById("multi-status");
  const list = document.getElementById("multi-facts");
  if (!status || !list) {
    return;
  }
  const sources = state.availableSources || [];
  status.textContent =
    sources.length >= 2
      ? `Watching ${sources.join(", ")}.`
      : sources.length === 1
        ? `Only ${sources[0]} is running. Start another database to watch several sources.`
        : "No source is running for the multi-source demo.";
  list.replaceChildren();
  const facts = state.facts || [];
  if (!facts.length) {
    const empty = document.createElement("li");
    empty.textContent = "No multi-source facts stored.";
    list.append(empty);
    return;
  }
  for (const fact of facts) {
    const item = document.createElement("li");
    const pill = document.createElement("span");
    pill.className = `status-pill ${fact.status}`;
    pill.textContent = fact.status;
    const text = document.createElement("div");
    text.textContent = fact.text;
    const meta = document.createElement("div");
    meta.textContent = (fact.links || [])
      .map((link) => `${link.source} ${link.table} ${link.rowId}`)
      .join("; ");
    item.append(pill, text, meta);
    if (fact.retireReason) {
      const reason = document.createElement("div");
      reason.textContent = fact.retireReason;
      item.append(reason);
    }
    list.append(item);
  }
}

function renderOperator(view) {
  const body = document.getElementById("operator-body");
  if (!body) {
    return;
  }
  body.replaceChildren();
  const selected = view.selected;
  const multi = view.multi;
  const blocks = [
    ["Selected source facts", selected?.facts],
    ["Selected source links", selected?.links],
    ["Selected source retirements", selected?.retirements],
    ["Selected source last live reads", selected?.lastReads],
    ["Multi-source facts", multi?.facts],
    ["Multi-source last live reads", multi?.lastReads],
  ];
  for (const [title, rows] of blocks) {
    const heading = document.createElement("h3");
    heading.textContent = title;
    const pre = document.createElement("pre");
    pre.textContent = JSON.stringify(rows ?? [], null, 2);
    body.append(heading, pre);
  }
}

async function refreshMulti() {
  const state = await api("/api/multi");
  renderMulti(state);
}

async function refreshOperator() {
  const view = await api("/api/operator");
  renderOperator(view);
}

document.getElementById("save-multi-source")?.addEventListener("click", async () => {
  setBusy(true);
  try {
    renderMulti(await api("/api/multi/fact", { method: "POST", body: "{}" }));
    await refreshOperator();
    setStatus("Saved one fact per running source.");
  } catch (error) {
    setStatus(error.message);
  } finally {
    setBusy(false);
  }
});

document.getElementById("lookup-multi-source")?.addEventListener("click", async () => {
  setBusy(true);
  try {
    renderMulti(await api("/api/multi/lookup", { method: "POST", body: "{}" }));
    await refreshOperator();
    setStatus("Looked up every watched source.");
  } catch (error) {
    setStatus(error.message);
  } finally {
    setBusy(false);
  }
});

document.getElementById("change-multi-postgres")?.addEventListener("click", async () => {
  setBusy(true);
  try {
    renderMulti(
      await api("/api/multi/plan", {
        method: "POST",
        body: JSON.stringify({ source: "postgres", plan: "annual" }),
      }),
    );
    await refreshOperator();
    setStatus("Changed the Postgres acme plan. Other sources stay live.");
  } catch (error) {
    setStatus(error.message);
  } finally {
    setBusy(false);
  }
});

document.getElementById("refresh-operator")?.addEventListener("click", async () => {
  setBusy(true);
  try {
    await refreshOperator();
    setStatus("Operator view refreshed.");
  } catch (error) {
    setStatus(error.message);
  } finally {
    setBusy(false);
  }
});

refresh()
  .then(() => refreshMulti())
  .then(() => refreshOperator())
  .catch((error) => {
    setStatus(error.message);
  });
