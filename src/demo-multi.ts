import type pg from "pg";
import { PostgresAdapter } from "./adapters/postgres.js";
import type { DatabaseAdapter } from "./adapters/types.js";
import {
  changePlanOutsideConversation,
  databaseUrl,
  insertSubscription,
} from "./db.js";
import { PostgresMemoryLog } from "./durable-store.js";
import { Rowtruth } from "./rowtruth.js";
import type { OperatorView } from "./types.js";
import {
  createDemoBackend,
  type DemoDatabase,
} from "./demo-backend.js";

export type MultiSourceDemoState = {
  availableSources: string[];
  facts: Array<{
    id: string;
    text: string;
    status: string;
    retireReason?: string;
    links: Array<{ source: string; table: string; rowId: string }>;
  }>;
  lastReads: OperatorView["lastReads"];
  retirements: OperatorView["retirements"];
  links: OperatorView["links"];
};

/**
 * One Rowtruth watching every demo database that is up.
 * A change on one source retires only facts tied to that source row.
 */
export class DemoMulti {
  private rowtruth: Rowtruth | null = null;
  private readonly adapters: DatabaseAdapter[] = [];
  private memoryLog: PostgresMemoryLog | null = null;
  private readonly rowIds = new Map<string, string>();

  constructor(
    private readonly postgresPool?: pg.Pool,
    private readonly postgresUrl = databaseUrl(),
  ) {}

  async start(available: DemoDatabase[]): Promise<void> {
    await this.stop();
    if (this.postgresPool) {
      this.memoryLog = new PostgresMemoryLog(this.postgresPool, "demo-multi");
    }

    const sources: Array<{ id: string; adapter: DatabaseAdapter }> = [];
    for (const kind of available) {
      const adapter = await this.openAdapter(kind);
      if (!adapter) {
        continue;
      }
      this.adapters.push(adapter);
      sources.push({ id: kind, adapter });
    }
    if (sources.length === 0) {
      return;
    }

    this.rowtruth = new Rowtruth({
      sources,
      memoryLog: this.memoryLog ?? undefined,
      memoryPool: this.memoryLog ? undefined : this.postgresPool,
    });
    await this.rowtruth.migrate();
    await this.seed();
    await this.rowtruth.startWatching();
  }

  async stop(): Promise<void> {
    if (this.rowtruth) {
      await this.rowtruth.stopWatching();
      this.rowtruth = null;
    }
    for (const adapter of this.adapters) {
      await adapter.close();
    }
    this.adapters.length = 0;
    this.rowIds.clear();
  }

  async saveFact(): Promise<MultiSourceDemoState> {
    const rowtruth = this.require();
    const records = [...this.rowIds.entries()].map(([source, rowId]) => ({
      source,
      table: "subscriptions",
      rowId,
    }));
    if (records.length < 2) {
      throw new Error(
        "Multi-source demo needs at least two running databases.",
      );
    }
    await rowtruth.saveFacts(
      records.map((record) => ({
        text: `Customer acme plan on ${record.source}`,
        records: record,
      })),
    );
    return this.state();
  }

  async changePlan(source: string, plan: string): Promise<MultiSourceDemoState> {
    if (source === "postgres" && this.postgresPool) {
      await changePlanOutsideConversation(this.postgresPool, "acme", plan);
    } else {
      const adapter = this.adapters.find((entry) => entry.sourceId === source || entry.kind === source);
      if (!adapter) {
        throw new Error(`Source ${source} is not running`);
      }
      const rowId = this.rowIds.get(source);
      if (!rowId) {
        throw new Error(`No acme row on ${source}`);
      }
      await adapter.updateRecord("subscriptions", rowId, { plan });
    }
    await this.require().wakeUp();
    await this.require().lookupFacts(
      [...this.rowIds.entries()].map(([id, rowId]) => ({
        source: id,
        table: "subscriptions",
        rowId,
      })),
    );
    return this.state();
  }

  async lookup(): Promise<MultiSourceDemoState> {
    await this.require().lookupFacts(
      [...this.rowIds.entries()].map(([source, rowId]) => ({
        source,
        table: "subscriptions",
        rowId,
      })),
    );
    return this.state();
  }

  operatorView(): OperatorView | null {
    return this.rowtruth?.operatorView() ?? null;
  }

  state(): MultiSourceDemoState {
    const view = this.rowtruth?.operatorView();
    return {
      availableSources: [...this.rowIds.keys()],
      facts: (view?.facts ?? []).map((fact) => ({
        id: fact.id,
        text: fact.text,
        status: fact.status,
        retireReason: fact.retireReason,
        links: fact.links,
      })),
      lastReads: view?.lastReads ?? [],
      retirements: view?.retirements ?? [],
      links: view?.links ?? [],
    };
  }

  private require(): Rowtruth {
    if (!this.rowtruth) {
      throw new Error("Multi-source demo is not running.");
    }
    return this.rowtruth;
  }

  private async seed(): Promise<void> {
    this.rowIds.clear();
    for (const adapter of this.adapters) {
      const source = adapter.sourceId === adapter.kind ? adapter.kind : adapter.sourceId;
      let row = await adapter.readSubscriptionByCustomer("acme");
      if (!row) {
        if (adapter.kind === "postgres" && this.postgresPool) {
          row = await insertSubscription(this.postgresPool, "acme", "monthly");
        } else if ("insertSubscription" in adapter) {
          row = await (
            adapter as DatabaseAdapter & {
              insertSubscription: (
                customerId: string,
                plan: string,
              ) => Promise<import("./types.js").SubscriptionRow>;
            }
          ).insertSubscription("acme", "monthly");
        }
      }
      if (row) {
        this.rowIds.set(source, String(row.id));
      }
    }
  }

  private async openAdapter(kind: DemoDatabase): Promise<DatabaseAdapter | null> {
    if (kind === "postgres" && this.postgresPool) {
      const adapter = new PostgresAdapter({
        pool: this.postgresPool,
        connectionString: this.postgresUrl,
        sourceId: "postgres",
      });
      return (await adapter.ping()) ? adapter : null;
    }
    const backend = await createDemoBackend(kind);
    if (!(await backend.ping())) {
      await backend.close();
      return null;
    }
    // Keep the backend adapter; DemoMulti owns close.
    return backend.adapter;
  }
}
