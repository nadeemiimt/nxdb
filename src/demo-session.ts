import type pg from "pg";
import { sleep } from "./adapters/mapping.js";
import { AgentMemoryTool } from "./agent-tools.js";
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
import type {
  AgentAnswer,
  FactLookup,
  FreshnessCheck,
  Memory,
  MemoryFact,
  Retirement,
  WriteReceipt,
} from "./types.js";

export const DEMO_CUSTOMER_ID = "acme";
export const DEMO_SECOND_CUSTOMER_ID = "beta";
export const DEMO_CUSTOMERS = [DEMO_CUSTOMER_ID, DEMO_SECOND_CUSTOMER_ID] as const;
export type DemoCustomer = (typeof DEMO_CUSTOMERS)[number];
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

export type DemoRecordView = {
  customerId: string;
  rowId: string;
  plan: string | null;
  status: string | null;
  updatedAt: string | null;
};

export type DemoFactView = {
  id: string;
  memoryId: string;
  text: string;
  status: MemoryFact["status"];
  retireReason?: string;
  customers: string[];
  rowIds: string[];
};

export type DemoLookupView = {
  records: Array<{
    customerId: string;
    rowId: string;
    plan: string | null;
    status: string | null;
    readAt: string;
  }>;
  liveFacts: DemoFactView[];
  retiredFacts: DemoFactView[];
};

export type DemoFreshnessView = {
  changed: boolean;
  records: Array<{
    customerId: string;
    rowId: string;
    changed: boolean;
    plan: string | null;
    status: string | null;
    readAt: string;
    retirementReasons: string[];
  }>;
  liveFacts: DemoFactView[];
  retiredFacts: DemoFactView[];
};

export type DemoReceiptView = {
  customerId: string;
  rowId: string;
  plan: string;
  status: string;
  writtenAt: string;
  retiredMemories: Array<{
    memoryId: string;
    memoryText: string;
    reason: string;
    retiredAt: string;
  }>;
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
  records: DemoRecordView[];
  toolOffMemories: DemoMemoryView[];
  toolOnMemories: DemoMemoryView[];
  agentFacts: DemoFactView[];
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
  private tool: AgentMemoryTool;
  private toolOffStore: MemoryStore;
  private chain: Promise<void> = Promise.resolve();
  private pipeline: PipelineStep[] = [];
  private rowCustomers = new Map<string, string>();

  constructor(pool: pg.Pool, connectionString: string);
  constructor(backend: DemoBackend);
  constructor(poolOrBackend: pg.Pool | DemoBackend, connectionString?: string) {
    this.backend =
      connectionString != null
        ? createPostgresBackend(poolOrBackend as pg.Pool, connectionString)
        : (poolOrBackend as DemoBackend);
    this.rowtruth = this.backend.createRowtruth();
    this.tool = new AgentMemoryTool(this.rowtruth);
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
      this.tool = new AgentMemoryTool(this.rowtruth);
      this.toolOffStore = new MemoryStore();
      this.rowCustomers = new Map();
      await this.backend.migrate();
      await this.backend.resetRecords();
      await this.rowtruth.migrate();
      await this.rowtruth.startWatching();

      const subscription = await this.backend.insert(
        DEMO_CUSTOMER_ID,
        DEMO_START_PLAN,
      );
      const beta = await this.backend.insert(
        DEMO_SECOND_CUSTOMER_ID,
        DEMO_START_PLAN,
      );
      this.rowCustomers.set(String(subscription.id), DEMO_CUSTOMER_ID);
      this.rowCustomers.set(String(beta.id), DEMO_SECOND_CUSTOMER_ID);
      await this.catchUpUntilSettled();

      const memoryText = `Customer ${DEMO_CUSTOMER_ID} is on the ${DEMO_START_PLAN} plan`;
      const links = [
        { table: "subscriptions", rowId: String(subscription.id) },
      ];
      this.toolOffStore.remember(memoryText, links);
      await this.tool.saveFact(memoryText, links[0]!);
      this.pipeline = [];

      return this.snapshot();
    });
  }

  async changePlan(plan: string, customerId = DEMO_CUSTOMER_ID): Promise<DemoState> {
    return this.enqueue(async () => {
      const next = normalizePlan(plan);
      const customer = normalizeCustomer(customerId);
      const updated = await this.backend.changePlan(customer, next);
      await this.catchUpUntilSettled();
      const state = await this.snapshot();
      this.pipeline = [
        {
          id: "write",
          label: `Write goes to ${this.backend.label}`,
          detail: `Customer ${customer} plan set to ${updated.plan} outside any conversation.`,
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

  async saveFact(text: string, customers: string[]): Promise<DemoState> {
    return this.enqueue(async () => {
      const records = await this.recordsFor(customers);
      const factText =
        text.trim() ||
        `Customer ${records.map((record) => record.customerId).join(" and ")} plan fact`;
      await this.tool.saveFact(factText, records.map(recordRef));
      return this.snapshot();
    });
  }

  async saveTwoRowMemory(): Promise<DemoState> {
    return this.enqueue(async () => {
      const acme = await this.requireRecord(DEMO_CUSTOMER_ID);
      const beta = await this.requireRecord(DEMO_SECOND_CUSTOMER_ID);
      await this.tool.saveFacts([
        {
          text: `Customer ${DEMO_CUSTOMER_ID} is on the ${acme.plan} plan`,
          records: recordRef(acme),
        },
        {
          text: `Customer ${DEMO_SECOND_CUSTOMER_ID} is on the ${beta.plan} plan`,
          records: recordRef(beta),
        },
      ]);
      return this.snapshot();
    });
  }

  async lookupFacts(customers: string[]): Promise<{
    state: DemoState;
    lookup: DemoLookupView;
  }> {
    return this.enqueue(async () => {
      const records = await this.recordsFor(customers);
      const lookup = await this.tool.lookupFacts(records.map(recordRef));
      return {
        state: await this.snapshot(),
        lookup: lookupView(lookup, this.rowCustomers),
      };
    });
  }

  async checkFreshness(customers: string[]): Promise<{
    state: DemoState;
    freshness: DemoFreshnessView;
  }> {
    return this.enqueue(async () => {
      const records = await this.recordsFor(customers);
      const freshness = await this.tool.checkFreshness(records.map(recordRef));
      return {
        state: await this.snapshot(),
        freshness: freshnessView(freshness, this.rowCustomers),
      };
    });
  }

  async writePlan(
    customerId: string,
    plan: string,
  ): Promise<{ state: DemoState; receipt: DemoReceiptView }> {
    return this.enqueue(async () => {
      const customer = normalizeCustomer(customerId);
      const next = normalizePlan(plan);
      const record = await this.requireRecord(customer);
      const receipt = await this.tool.writeRecord(
        "subscriptions",
        record.rowId,
        { plan: next },
      );
      await this.catchUpUntilSettled();
      const state = await this.snapshot();
      this.pipeline = [
        {
          id: "write",
          label: `Write goes to ${this.backend.label}`,
          detail: `Rowtruth wrote customer ${customer} to the ${receipt.row.plan} plan.`,
        },
        {
          id: "stored",
          label: `The ${recordNoun(this.backend.kind)} is stored`,
          detail: `Live ${recordNoun(this.backend.kind)} ${receipt.rowId} now has plan ${receipt.row.plan}.`,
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
          label: receipt.retiredMemories.length
            ? "Linked memory is retired"
            : "Linked memory is checked",
          detail:
            receipt.retiredMemories[0]?.reason ??
            "No linked memory needed retirement.",
        },
      ];
      return {
        state: await this.snapshot(),
        receipt: receiptView(receipt, customer),
      };
    });
  }

  async getState(): Promise<DemoState> {
    return this.enqueue(async () => {
      await this.catchUpUntilSettled();
      return this.snapshot();
    });
  }

  async refreshOperatorView() {
    return this.enqueue(async () => {
      await this.catchUpUntilSettled();
      return this.rowtruth.operatorView();
    });
  }

  operatorView() {
    return this.rowtruth.operatorView();
  }

  memoryApi() {
    return this.rowtruth;
  }

  private async catchUpUntilSettled(): Promise<void> {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await this.rowtruth.catchUp();
      let needsRetire = false;
      for (const customerId of DEMO_CUSTOMERS) {
        const live = await this.backend.readByCustomer(customerId);
        if (!live) {
          continue;
        }
        await this.rowtruth.lookupFacts({
          table: "subscriptions",
          rowId: String(live.id),
        });
        const linked = this.rowtruth.store.factsLinkedTo(
          "subscriptions",
          String(live.id),
        );
        if (
          linked.some(
            (fact) =>
              fact.status === "active" &&
              !new RegExp(`\\b${live.plan}\\b`, "i").test(fact.text),
          )
        ) {
          needsRetire = true;
        }
      }
      if (!needsRetire) {
        return;
      }
      await sleep(50);
    }
  }

  private async snapshot(): Promise<DemoState> {
    const records: DemoRecordView[] = [];
    for (const customerId of DEMO_CUSTOMERS) {
      const row = await this.backend.readByCustomer(customerId);
      if (row) {
        this.rowCustomers.set(String(row.id), customerId);
      }
      records.push({
        customerId,
        rowId: row ? String(row.id) : "",
        plan: row?.plan ?? null,
        status: row?.status ?? null,
        updatedAt: row?.updatedAt.toISOString() ?? null,
      });
    }
    const row = records.find((record) => record.customerId === DEMO_CUSTOMER_ID);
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
      liveUpdatedAt: row?.updatedAt ?? null,
      subscriptionId: row?.rowId || null,
      records,
      toolOffMemories: this.toolOffStore.memories.map(memoryView),
      toolOnMemories: this.rowtruth.store.memories.map(memoryView),
      agentFacts: this.rowtruth.store.facts.map((fact) =>
        factView(fact, this.rowCustomers),
      ),
      retirements: this.rowtruth.retirements().map(retirementView),
      pipeline: this.pipeline,
    };
  }

  private async recordsFor(customers: string[]): Promise<DemoRecordView[]> {
    const ids = customers.length ? customers : [DEMO_CUSTOMER_ID];
    const records: DemoRecordView[] = [];
    for (const customerId of ids) {
      records.push(await this.requireRecord(normalizeCustomer(customerId)));
    }
    return records;
  }

  private async requireRecord(customerId: DemoCustomer): Promise<DemoRecordView> {
    const row = await this.backend.readByCustomer(customerId);
    if (!row) {
      throw new Error(`No subscription for customer ${customerId}`);
    }
    this.rowCustomers.set(String(row.id), customerId);
    return {
      customerId,
      rowId: String(row.id),
      plan: row.plan,
      status: row.status,
      updatedAt: row.updatedAt.toISOString(),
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

export function isDemoCustomer(value: string): value is DemoCustomer {
  return (DEMO_CUSTOMERS as readonly string[]).includes(value);
}

function normalizePlan(plan: string): DemoPlan {
  const trimmed = plan.trim().toLowerCase();
  if (!isDemoPlan(trimmed)) {
    throw new Error(`Plan must be monthly or annual, not ${plan}`);
  }
  return trimmed;
}

function normalizeCustomer(customerId: string): DemoCustomer {
  const trimmed = customerId.trim().toLowerCase();
  if (!isDemoCustomer(trimmed)) {
    throw new Error(`Customer must be acme or beta, not ${customerId}`);
  }
  return trimmed;
}

function recordRef(record: DemoRecordView) {
  return { table: "subscriptions", rowId: record.rowId };
}

function factView(
  fact: MemoryFact,
  rowCustomers: Map<string, string>,
): DemoFactView {
  return {
    id: fact.id,
    memoryId: fact.memoryId,
    text: fact.text,
    status: fact.status,
    retireReason: fact.retireReason,
    customers: fact.links.map(
      (link) => rowCustomers.get(link.rowId) ?? link.rowId,
    ),
    rowIds: fact.links.map((link) => link.rowId),
  };
}

function lookupView(
  lookup: FactLookup,
  rowCustomers: Map<string, string>,
): DemoLookupView {
  return {
    records: lookup.records.map((record) => ({
      customerId: rowCustomers.get(record.rowId) ?? record.rowId,
      rowId: record.rowId,
      plan: record.row?.plan ?? null,
      status: record.row?.status ?? null,
      readAt: record.readAt.toISOString(),
    })),
    liveFacts: lookup.liveFacts.map((fact) => factView(fact, rowCustomers)),
    retiredFacts: lookup.retiredFacts.map((fact) => factView(fact, rowCustomers)),
  };
}

function freshnessView(
  freshness: FreshnessCheck,
  rowCustomers: Map<string, string>,
): DemoFreshnessView {
  return {
    changed: freshness.changed,
    records: freshness.records.map((record) => ({
      customerId: rowCustomers.get(record.rowId) ?? record.rowId,
      rowId: record.rowId,
      changed: record.changed,
      plan: record.live?.plan ?? null,
      status: record.live?.status ?? null,
      readAt: record.readAt.toISOString(),
      retirementReasons: record.retirementReasons,
    })),
    liveFacts: freshness.liveFacts.map((fact) => factView(fact, rowCustomers)),
    retiredFacts: freshness.retiredFacts.map((fact) =>
      factView(fact, rowCustomers),
    ),
  };
}

function receiptView(receipt: WriteReceipt, customerId: string): DemoReceiptView {
  return {
    customerId,
    rowId: receipt.rowId,
    plan: receipt.row.plan,
    status: receipt.row.status,
    writtenAt: receipt.writtenAt.toISOString(),
    retiredMemories: receipt.retiredMemories.map(retirementView),
  };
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
