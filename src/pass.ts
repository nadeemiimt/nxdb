import type { AgentAnswer, Retirement } from "./types.js";

export type PassCheck = {
  ok: boolean;
  failures: string[];
};

/**
 * First-build pass condition: after a plan change outside any conversation,
 * no answer uses the retired plan, and every retirement shows its reason.
 */
export function checkPassCondition(input: {
  retiredPlan: string;
  currentPlan: string;
  answers: AgentAnswer[];
  retirements: Retirement[];
}): PassCheck {
  const failures: string[] = [];
  const retired = input.retiredPlan.trim().toLowerCase();
  const current = input.currentPlan.trim().toLowerCase();

  if (input.answers.length === 0) {
    failures.push("No answers were recorded after the plan change");
  }

  for (const answer of input.answers) {
    const text = answer.answer.toLowerCase();
    if (retired && new RegExp(`\\b${escapeRegExp(retired)}\\b`, "i").test(text)) {
      failures.push(
        `Answer used the retired plan "${input.retiredPlan}": ${answer.answer}`,
      );
    }
    if (current && !new RegExp(`\\b${escapeRegExp(current)}\\b`, "i").test(text)) {
      failures.push(
        `Answer did not use the live plan "${input.currentPlan}": ${answer.answer}`,
      );
    }
    if (answer.livePlan?.toLowerCase() !== current) {
      failures.push(
        `Live read plan was ${answer.livePlan ?? "missing"}, expected ${input.currentPlan}`,
      );
    }
  }

  if (input.retirements.length === 0) {
    failures.push("No memories were retired after the linked row changed");
  }

  for (const retirement of input.retirements) {
    if (!retirement.reason.trim()) {
      failures.push(`Retirement of memory ${retirement.memoryId} has no reason`);
    }
  }

  return { ok: failures.length === 0, failures };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
