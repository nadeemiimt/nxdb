import type { MemoryStore } from "./memory-store.js";
import type { AgentAnswer, Memory } from "./types.js";

const PLAN_IN_MEMORY = /\bon the ([a-z0-9_-]+) plan\b/i;

/**
 * Support agent with Rowtruth off. It answers only from stored memory and
 * never reads the live subscription row, so a plan change outside the
 * conversation can leave it repeating the old plan.
 */
export class MemoryOnlyAgent {
  constructor(private readonly store: MemoryStore) {}

  askAboutPlan(customerId: string, question?: string): AgentAnswer {
    const asked =
      question?.trim() || `What plan is customer ${customerId} on?`;
    const memories = this.store.activeMemories();
    const usedMemoryIds: string[] = [];
    let rememberedPlan: string | null = null;

    for (const memory of memories) {
      const plan = planFromMemory(memory, customerId);
      if (plan) {
        rememberedPlan = plan;
        usedMemoryIds.push(memory.id);
        break;
      }
    }

    const answer = rememberedPlan
      ? `Customer ${customerId} is on the ${rememberedPlan} plan.`
      : `I do not have a stored memory of customer ${customerId}'s plan.`;

    return {
      question: asked,
      answer,
      livePlan: null,
      liveReadAt: new Date(0),
      usedMemoryIds,
      retiredMemories: [],
    };
  }
}

function planFromMemory(memory: Memory, customerId: string): string | null {
  if (!memory.text.toLowerCase().includes(customerId.toLowerCase())) {
    return null;
  }
  const match = memory.text.match(PLAN_IN_MEMORY);
  return match?.[1] ?? null;
}
