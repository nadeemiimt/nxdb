import {
  changeSummary,
  createDemoBackend,
  createPostgresBackend,
  databaseLabel,
  DEMO_DATABASES,
  isDemoDatabase,
  probeDatabases,
  type DemoDatabase,
  type DemoDatabaseInfo,
} from "./demo-backend.js";
import { DemoSession, type DemoState } from "./demo-session.js";
import type pg from "pg";

export class DemoHub {
  private selected: DemoDatabase = "postgres";
  private readonly sessions = new Map<DemoDatabase, DemoSession>();
  private readonly backends = new Map<
    DemoDatabase,
    Awaited<ReturnType<typeof createDemoBackend>>
  >();
  private databases: DemoDatabaseInfo[] = [];
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly postgresPool?: pg.Pool,
    private readonly postgresUrl?: string,
  ) {}

  async start(): Promise<void> {
    this.databases = await probeDatabases();
    for (const info of this.databases) {
      if (!info.available) {
        continue;
      }
      await this.openSession(info.id);
    }
    if (!this.sessions.has("postgres")) {
      const first = this.databases.find((info) => info.available);
      if (first) {
        this.selected = first.id;
      }
    }
  }

  async stop(): Promise<void> {
    for (const session of this.sessions.values()) {
      await session.stop();
    }
    for (const backend of this.backends.values()) {
      await backend.close();
    }
    this.sessions.clear();
    this.backends.clear();
  }

  async listDatabases(): Promise<DemoDatabaseInfo[]> {
    this.databases = await probeDatabases();
    return this.databases;
  }

  async select(database: string): Promise<DemoState> {
    return this.enqueue(async () => {
      if (!isDemoDatabase(database)) {
        throw new Error("Database must be postgres, mongodb, sqlserver, or cassandra.");
      }
      this.selected = database;
      this.databases = await probeDatabases();
      const info = this.databases.find((entry) => entry.id === database);
      if (info?.available && !this.sessions.has(database)) {
        await this.openSession(database);
      }
      return this.snapshot();
    });
  }

  async getState(): Promise<DemoState> {
    return this.enqueue(() => this.snapshot());
  }

  async reset(): Promise<DemoState> {
    return this.enqueue(async () => {
      const session = this.requireSession();
      await session.reset();
      return this.snapshot();
    });
  }

  async changePlan(plan: string, customerId?: string): Promise<DemoState> {
    return this.enqueue(async () => {
      const session = this.requireSession();
      await session.changePlan(plan, customerId);
      return this.snapshot();
    });
  }

  async saveFact(text: string, customers: string[]): Promise<DemoState> {
    return this.enqueue(async () => {
      const session = this.requireSession();
      await session.saveFact(text, customers);
      return this.snapshot();
    });
  }

  async saveTwoRowMemory(): Promise<DemoState> {
    return this.enqueue(async () => {
      const session = this.requireSession();
      await session.saveTwoRowMemory();
      return this.snapshot();
    });
  }

  async lookupFacts(customers: string[]) {
    return this.enqueue(async () => {
      const session = this.requireSession();
      const result = await session.lookupFacts(customers);
      return { ...result, state: await this.snapshot() };
    });
  }

  async checkFreshness(customers: string[]) {
    return this.enqueue(async () => {
      const session = this.requireSession();
      const result = await session.checkFreshness(customers);
      return { ...result, state: await this.snapshot() };
    });
  }

  async writePlan(customerId: string, plan: string) {
    return this.enqueue(async () => {
      const session = this.requireSession();
      const result = await session.writePlan(customerId, plan);
      return { ...result, state: await this.snapshot() };
    });
  }

  async ask(
    question: string,
    mode: "off" | "on" | "compare",
  ): Promise<{ state: DemoState; answers: Awaited<ReturnType<DemoSession["ask"]>>["answers"] }> {
    return this.enqueue(async () => {
      const session = this.requireSession();
      const result = await session.ask(question, mode);
      return { state: await this.snapshot(), answers: result.answers };
    });
  }

  private async openSession(kind: DemoDatabase): Promise<void> {
    const backend =
      kind === "postgres" && this.postgresPool && this.postgresUrl
        ? createPostgresBackend(this.postgresPool, this.postgresUrl)
        : await createDemoBackend(kind);
    if (!(await backend.ping())) {
      await backend.close();
      return;
    }
    const session = new DemoSession(backend);
    await session.start();
    this.backends.set(kind, backend);
    this.sessions.set(kind, session);
  }

  private requireSession(): DemoSession {
    const session = this.sessions.get(this.selected);
    if (!session) {
      const info = this.databases.find((entry) => entry.id === this.selected);
      throw new Error(
        info?.reason ||
          `${databaseLabel(this.selected)} is not running.`,
      );
    }
    return session;
  }

  private async snapshot(): Promise<DemoState & { databases: DemoDatabaseInfo[] }> {
    const info = this.databases.find((entry) => entry.id === this.selected);
    const session = this.sessions.get(this.selected);
    if (!session || !info?.available) {
      return {
        available: false,
        database: this.selected,
        databaseLabel: databaseLabel(this.selected),
        changeFeed: null,
        changeSummary: changeSummary(null, this.selected),
        unavailableReason:
          info?.reason || `${databaseLabel(this.selected)} is not running.`,
        customerId: "acme",
        livePlan: null,
        liveStatus: null,
        liveUpdatedAt: null,
        subscriptionId: null,
        records: [],
        toolOffMemories: [],
        toolOnMemories: [],
        agentFacts: [],
        retirements: [],
        pipeline: [],
        databases: this.databases,
      };
    }
    const state = await session.getState();
    return { ...state, databases: this.databases };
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

export { DEMO_DATABASES };
