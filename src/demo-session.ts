import type pg from "pg";
import { MemoryOnlyAgent } from "./naive-agent.js";
import { SupportAgent } from "./agent.js";
import {
  changePlanOutsideConversation,
  insertSubscription,
  readSubscriptionByCustomer,
  resetDatabase,
} from "./db.js";
import { MemoryStore } from "./memory-store.js";
import { Rowtruth } from "./rowtruth.js";
import type { AgentAnswer, Memory, Retirement } from "./types.js";

export const DEMO_CUSTOMER_ID = "acme";
export const DEMO_START_PLAN = "monthly";
export const DEMO_PLANS = ["monthly", "annual"] as const;
export type DemoPlan = (typeof DEMO_PLANS)[number];

export type DemoMemoryView = {
  id: string;
  text: string;
  status: Memory["status"];
  retireReason?: string;
};

export type DemoAnswerView = {
  mode: "off" | "on";
  question: string;
  answer: string;
  source: "memory" | "live-row";
  livePlan: string | null;
  liveReadAt: string | null;
  usedMemoryIds: string[];
  stale: boolean;
  retirements: Array<{
    memoryId: string;
    memoryText: string;
    reason: string;
    retiredAt: string;
  }>;
};

export type DemoState = {
  customerId: string;
  livePlan: string | null;
  liveStatus: string | null;
  liveUpdatedAt: string | null;
  subscriptionId: number | string | null;
  toolOffMemories: DemoMemoryView[];
  toolOnMemories: DemoMemoryView[];
  retirements: Array<{
    memoryId: string;
    memoryText: string;
    reason: string;
    retiredAt: string;
  }>;
};

/**
 * In-process demo of the same customer with Rowtruth off and on.
 * The tool-off agent keeps its original memory. The tool-on agent uses
 * Rowtruth: linked memories retire when the row changes, then it reads live.
 */
export class DemoSession {
  private readonly pool: pg.Pool;
  private readonly connectionString: string;
  private rowtruth: Rowtruth;
  private toolOffStore: MemoryStore;
  private chain: Promise<void> = Promise.resolve();

  constructor(pool: pg.Pool, connectionString: string) {
    this.pool = pool;
    this.connectionString = connectionString;
    this.rowtruth = new Rowtruth({ pool, connectionString });
    this.toolOffStore = new MemoryStore();
  }

  async start(): Promise<void> {
    await this.rowtruth.migrate();
    await this.rowtruth.startWatching();
    await this.reset();
  }

  async stop(): Promise<void> {
    await this.rowtruth.stopWatching();
  }

  async reset(): Promise<DemoState> {
    return this.enqueue(async () => {
      await this.rowtruth.stopWatching();
      this.rowtruth = new Rowtruth({
        pool: this.pool,
        connectionString: this.connectionString,
      });
      this.toolOffStore = new MemoryStore();
      await this.rowtruth.migrate();
      await resetDatabase(this.pool);
      await this.rowtruth.startWatching();

      const subscription = await insertSubscription(
        this.pool,
        DEMO_CUSTOMER_ID,
        DEMO_START_PLAN,
      );
      await this.rowtruth.catchUp();

      const memoryText = `Customer ${DEMO_CUSTOMER_ID} is on the ${DEMO_START_PLAN} plan`;
      const links = [
        { table: "subscriptions", rowId: String(subscription.id) },
      ];
      this.toolOffStore.remember(memoryText, links);
      this.rowtruth.remember(memoryText, links);

      return this.snapshot();
    });
  }

  async changePlan(plan: string): Promise<DemoState> {
    return this.enqueue(async () => {
      const next = normalizePlan(plan);
      await changePlanOutsideConversation(this.pool, DEMO_CUSTOMER_ID, next);
      await this.rowtruth.catchUp();
      return this.snapshot();
    });
  }

  async ask(
    question: string,
    mode: "off" | "on" | "compare",
  ): Promise<{ state: DemoState; answers: DemoAnswerView[] }> {
    return this.enqueue(async () => {
      const asked = question.trim() || `What plan is customer ${DEMO_CUSTOMER_ID} on?`;
      const state = await this.snapshot();
      const answers: DemoAnswerView[] = [];

      if (mode === "off" || mode === "compare") {
        const naive = new MemoryOnlyAgent(this.toolOffStore);
        answers.push(
          toAnswerView("off", naive.askAboutPlan(DEMO_CUSTOMER_ID, asked), state),
        );
      }

      if (mode === "on" || mode === "compare") {
        const agent = new SupportAgent(this.rowtruth);
        const live = await agent.askAboutPlan(DEMO_CUSTOMER_ID, asked);
        answers.push(toAnswerView("on", live, state));
      }

      return { state: await this.snapshot(), answers };
    });
  }

  async getState(): Promise<DemoState> {
    return this.enqueue(() => this.snapshot());
  }

  private async snapshot(): Promise<DemoState> {
    const row = await readSubscriptionByCustomer(this.pool, DEMO_CUSTOMER_ID);
    return {
      customerId: DEMO_CUSTOMER_ID,
      livePlan: row?.plan ?? null,
      liveStatus: row?.status ?? null,
      liveUpdatedAt: row?.updatedAt.toISOString() ?? null,
      subscriptionId: row?.id ?? null,
      toolOffMemories: this.toolOffStore.memories.map(memoryView),
      toolOnMemories: this.rowtruth.store.memories.map(memoryView),
      retirements: this.rowtruth.retirements().map(retirementView),
    };
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.chain.then(work, work);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

export function isDemoPlan(value: string): value is DemoPlan {
  return (DEMO_PLANS as readonly string[]).includes(value);
}

function normalizePlan(plan: string): DemoPlan {
  const trimmed = plan.trim().toLowerCase();
  if (!isDemoPlan(trimmed)) {
    throw new Error(`Plan must be monthly or annual, not ${plan}`);
  }
  return trimmed;
}

function memoryView(memory: Memory): DemoMemoryView {
  return {
    id: memory.id,
    text: memory.text,
    status: memory.status,
    retireReason: memory.retireReason,
  };
}

function retirementView(retirement: Retirement) {
  return {
    memoryId: retirement.memoryId,
    memoryText: retirement.memoryText,
    reason: retirement.reason,
    retiredAt: retirement.retiredAt.toISOString(),
  };
}

function toAnswerView(
  mode: "off" | "on",
  answer: AgentAnswer,
  state: DemoState,
): DemoAnswerView {
  const livePlan = state.livePlan;
  const stale =
    Boolean(livePlan) &&
    !new RegExp(`\\b${escapeRegExp(livePlan!)}\\b`, "i").test(answer.answer);

  if (mode === "off") {
    return {
      mode,
      question: answer.question,
      answer: answer.answer,
      source: "memory",
      livePlan: null,
      liveReadAt: null,
      usedMemoryIds: answer.usedMemoryIds,
      stale,
      retirements: [],
    };
  }

  return {
    mode,
    question: answer.question,
    answer: answer.answer,
    source: "live-row",
    livePlan: answer.livePlan,
    liveReadAt: answer.liveReadAt.toISOString(),
    usedMemoryIds: answer.usedMemoryIds,
    stale,
    retirements: answer.retiredMemories.map(retirementView),
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
