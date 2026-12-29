import type pg from "pg";
import { sleep } from "./adapters/mapping.js";
import { MemoryOnlyAgent } from "./naive-agent.js";
import { SupportAgent } from "./agent.js";
import {
  changeSummary,
  createPostgresBackend,
  recordNoun,
  type DemoBackend,
  type DemoDatabase,
} from "./demo-backend.js";
import { MemoryStore } from "./memory-store.js";
import type { Rowtruth } from "./rowtruth.js";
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

export type PipelineStep = {
  id: "write" | "stored" | "change" | "memory" | "answer";
  label: string;
  detail: string;
};

export type DemoState = {
  available: boolean;
  database: DemoDatabase;
  databaseLabel: string;
  changeFeed: string | null;
  changeSummary: string;
  unavailableReason: string | null;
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
  pipeline: PipelineStep[];
};

/**
 * In-process demo of the same customer with Rowtruth off and on.
 * The tool-off agent keeps its original memory. The tool-on agent uses
 * Rowtruth: linked memories retire when the row changes, then it reads live.
 */
export class DemoSession {
  private readonly backend: DemoBackend;
  private rowtruth: Rowtruth;
  private toolOffStore: MemoryStore;
  private chain: Promise<void> = Promise.resolve();
  private pipeline: PipelineStep[] = [];

  constructor(pool: pg.Pool, connectionString: string);
  constructor(backend: DemoBackend);
  constructor(poolOrBackend: pg.Pool | DemoBackend, connectionString?: string) {
    this.backend =
      connectionString != null
        ? createPostgresBackend(poolOrBackend as pg.Pool, connectionString)
        : (poolOrBackend as DemoBackend);
    this.rowtruth = this.backend.createRowtruth();
    this.toolOffStore = new MemoryStore();
  }

  async start(): Promise<void> {
    await this.rowtruth.migrate();
    await this.backend.migrate();
    await this.rowtruth.startWatching();
    await this.reset();
  }

  async stop(): Promise<void> {
    await this.rowtruth.stopWatching();
  }

  async reset(): Promise<DemoState> {
    return this.enqueue(async () => {
      await this.rowtruth.stopWatching();
      this.rowtruth = this.backend.createRowtruth();
      this.toolOffStore = new MemoryStore();
      await this.backend.migrate();
      await this.backend.resetRecords();
      await this.rowtruth.migrate();
      await this.rowtruth.startWatching();

      const subscription = await this.backend.insert(
        DEMO_CUSTOMER_ID,
        DEMO_START_PLAN,
      );
      await this.catchUpUntilSettled();

      const memoryText = `Customer ${DEMO_CUSTOMER_ID} is on the ${DEMO_START_PLAN} plan`;
      const links = [
        { table: "subscriptions", rowId: String(subscription.id) },
      ];
      this.toolOffStore.remember(memoryText, links);
      this.rowtruth.remember(memoryText, links);
      this.pipeline = [];

      return this.snapshot();
    });
  }

  async changePlan(plan: string): Promise<DemoState> {
    return this.enqueue(async () => {
      const next = normalizePlan(plan);
      const updated = await this.backend.changePlan(DEMO_CUSTOMER_ID, next);
      await this.catchUpUntilSettled();
      const state = await this.snapshot();
      this.pipeline = [
        {
          id: "write",
          label: `Write goes to ${this.backend.label}`,
          detail: `Plan set to ${updated.plan} outside any conversation.`,
        },
        {
          id: "stored",
          label: `The ${recordNoun(this.backend.kind)} is stored`,
          detail: `Live ${recordNoun(this.backend.kind)} ${updated.id} now has plan ${updated.plan}.`,
        },
        {
          id: "change",
          label: changeStepLabel(this.backend.adapter.changeFeed),
          detail: changeSummary(
            this.backend.adapter.changeFeed,
            this.backend.kind,
          ),
        },
        {
          id: "memory",
          label: state.retirements.length
            ? "Linked memory is retired"
            : "Linked memory is checked",
          detail:
            state.retirements[0]?.reason ??
            "No linked memory needed retirement.",
        },
      ];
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

      const on = answers.find((answer) => answer.mode === "on");
      const off = answers.find((answer) => answer.mode === "off");
      this.pipeline = [
        ...this.pipeline.filter((step) => step.id !== "answer"),
        {
          id: "answer",
          label: "Answer uses the live record when the tool is on",
          detail: [
            off ? `Tool off: ${off.answer}` : null,
            on ? `Tool on: ${on.answer}` : null,
            on?.retirements[0]?.reason
              ? `Retirement: ${on.retirements[0].reason}`
              : null,
          ]
            .filter(Boolean)
            .join(" "),
        },
      ];

      return { state: await this.snapshot(), answers };
    });
  }

  async getState(): Promise<DemoState> {
    return this.enqueue(() => this.snapshot());
  }

  private async catchUpUntilSettled(): Promise<void> {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await this.rowtruth.catchUp();
      const live = await this.backend.readByCustomer(DEMO_CUSTOMER_ID);
      if (!live) {
        return;
      }
      const linked = this.rowtruth.store.memoriesLinkedTo(
        "subscriptions",
        String(live.id),
      );
      const needsRetire = linked.some(
        (memory) =>
          memory.status === "active" &&
          !new RegExp(`\\b${live.plan}\\b`, "i").test(memory.text),
      );
      if (!needsRetire) {
        return;
      }
      await sleep(50);
    }
  }

  private async snapshot(): Promise<DemoState> {
    const row = await this.backend.readByCustomer(DEMO_CUSTOMER_ID);
    return {
      available: true,
      database: this.backend.kind,
      databaseLabel: this.backend.label,
      changeFeed: this.backend.adapter.changeFeed,
      changeSummary: changeSummary(
        this.backend.adapter.changeFeed,
        this.backend.kind,
      ),
      unavailableReason: null,
      customerId: DEMO_CUSTOMER_ID,
      livePlan: row?.plan ?? null,
      liveStatus: row?.status ?? null,
      liveUpdatedAt: row?.updatedAt.toISOString() ?? null,
      subscriptionId: row?.id ?? null,
      toolOffMemories: this.toolOffStore.memories.map(memoryView),
      toolOnMemories: this.rowtruth.store.memories.map(memoryView),
      retirements: this.rowtruth.retirements().map(retirementView),
      pipeline: this.pipeline,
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

function changeStepLabel(feed: string): string {
  if (feed === "postgres-notify" || feed === "mongodb-change-stream") {
    return "The change event fires";
  }
  return "The poll notices the change";
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
