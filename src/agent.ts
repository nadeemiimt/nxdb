import type { Rowtruth } from "./rowtruth.js";
import type { AgentAnswer } from "./types.js";

/**
 * Deterministic support agent. It never answers from a retired memory, and it
 * always reads the live subscription row before it names a plan.
 */
export class SupportAgent {
  constructor(private readonly rowtruth: Rowtruth) {}

  async askAboutPlan(
    customerId: string,
    question?: string,
    options: { catchUp?: boolean } = {},
  ): Promise<AgentAnswer> {
    const asked =
      question?.trim() || `What plan is customer ${customerId} on?`;
    const context = await this.rowtruth.contextForCustomer(customerId, options);
    const livePlan = context.live.row?.plan ?? null;
    const liveReadAt = context.live.readAt;

    const usedMemoryIds: string[] = [];
    if (livePlan) {
      for (const memory of context.activeMemories) {
        if (memoryMentionsPlan(memory.text, livePlan)) {
          usedMemoryIds.push(memory.id);
        }
      }
    }

    const retiredMemories = this.rowtruth
      .retirements()
      .filter((retirement) =>
        context.retiredMemories.some((memory) => memory.id === retirement.memoryId),
      );

    let answer: string;
    if (!context.live.row) {
      answer = `I have no live subscription row for customer ${customerId}, so I will not guess a plan from memory.`;
    } else {
      answer = `Customer ${customerId} is on the ${livePlan} plan.`;
    }

    return {
      question: asked,
      answer,
      livePlan,
      liveReadAt,
      usedMemoryIds,
      retiredMemories,
    };
  }
}

function memoryMentionsPlan(text: string, plan: string): boolean {
  const pattern = new RegExp(`\\b${escapeRegExp(plan)}\\b`, "i");
  return pattern.test(text);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
