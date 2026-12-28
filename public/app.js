const els = {
  customer: document.getElementById("customer"),
  livePlan: document.getElementById("live-plan"),
  liveStatus: document.getElementById("live-status"),
  liveUpdated: document.getElementById("live-updated"),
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

function renderState(state) {
  els.customer.textContent = state.customerId;
  els.livePlan.textContent = state.livePlan ?? "none";
  els.liveStatus.textContent = state.liveStatus ?? "none";
  els.liveUpdated.textContent = state.liveUpdatedAt ?? "none";
  renderMemories(els.offMemories, state.toolOffMemories);
  renderMemories(els.onMemories, state.toolOnMemories);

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
}

function renderAnswers(answers) {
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
        ? "Source: stored memory. This answer does not match the live Postgres plan."
        : "Source: stored memory.";
    }
    if (answer.mode === "on") {
      els.answerOn.hidden = false;
      els.answerOn.classList.toggle("stale", answer.stale);
      els.answerOn.classList.toggle("fresh", !answer.stale);
      els.onText.textContent = answer.answer;
      const liveBits = [
        "Source: live subscriptions row",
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

async function refresh() {
  const state = await api("/api/state");
  renderState(state);
}

document.querySelectorAll("[data-plan]").forEach((button) => {
  button.addEventListener("click", async () => {
    setBusy(true);
    setStatus("Writing the new plan to Postgres…");
    try {
      const state = await api("/api/plan", {
        method: "POST",
        body: JSON.stringify({ plan: button.dataset.plan }),
      });
      renderState(state);
      setStatus(
        `Postgres now has customer ${state.customerId} on the ${state.livePlan} plan.`,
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
    renderAnswers(result.answers);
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
    setStatus("Demo reset: customer acme is on the monthly plan.");
  } catch (error) {
    setStatus(error.message);
  } finally {
    setBusy(false);
  }
});

refresh().catch((error) => {
  setStatus(error.message);
});
