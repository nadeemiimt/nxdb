const els = {
  customer: document.getElementById("customer"),
  livePlan: document.getElementById("live-plan"),
  liveStatus: document.getElementById("live-status"),
  liveUpdated: document.getElementById("live-updated"),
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
  renderMemories(els.offMemories, state.toolOffMemories);
  renderMemories(els.onMemories, state.toolOnMemories);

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
      const state = await api("/api/plan", {
        method: "POST",
        body: JSON.stringify({ plan: button.dataset.plan }),
      });
      renderState(state);
      setStatus(
        `${state.databaseLabel} now has customer ${state.customerId} on the ${state.livePlan} plan.`,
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
    resetPipeline();
    setStatus(
      state.available
        ? `Demo reset: customer acme is on the monthly plan in ${state.databaseLabel}.`
        : state.unavailableReason,
    );
  } catch (error) {
    setStatus(error.message);
  } finally {
    setBusy(false);
  }
});

refresh().catch((error) => {
  setStatus(error.message);
});
