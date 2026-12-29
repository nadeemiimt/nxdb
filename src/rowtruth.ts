import type pg from "pg";
import { PostgresAdapter } from "./adapters/postgres.js";
import type { DatabaseAdapter } from "./adapters/types.js";
import { MemoryStore } from "./memory-store.js";
import { retirementReason } from "./reason.js";
import type {
  AgentContext,
  LiveRead,
  Memory,
  Retirement,
  RowChange,
} from "./types.js";

export type RowtruthOptions = {
  adapter?: DatabaseAdapter;
  pool?: pg.Pool;
  connectionString?: string;
  store?: MemoryStore;
};

/**
 * Watches declared source records, retires dependent memories when those
 * records change, and reads the live record before the agent answers.
 * Postgres remains the default adapter; MongoDB, SQL Server, and Cassandra
 * sit behind the same interface.
 */
export class Rowtruth {
  readonly store: MemoryStore;
  readonly adapter: DatabaseAdapter;
  private drainChain: Promise<void> = Promise.resolve();
  private watching = false;

  constructor(options: RowtruthOptions) {
    this.adapter = resolveAdapter(options);
    this.store = options.store ?? new MemoryStore();
  }

  async migrate(): Promise<void> {
    await this.adapter.migrate();
  }

  remember(
    text: string,
    links: Array<{ table: string; rowId: string }>,
  ): Memory {
    return this.store.remember(text, links);
  }

  declareLink(memoryId: string, table: string, rowId: string) {
    return this.store.declareLink(memoryId, table, rowId);
  }

  retirements(): Retirement[] {
    return [...this.store.retirements];
  }

  async startWatching(): Promise<void> {
    if (this.watching) {
      return;
    }
    await this.adapter.startWatching(() => {
      void this.catchUp();
    });
    this.watching = true;
    await this.catchUp();
  }

  async stopWatching(): Promise<void> {
    this.watching = false;
    await this.adapter.stopWatching();
  }

  /** Drain unprocessed row changes and retire linked memories. */
  async catchUp(): Promise<Retirement[]> {
    let recorded: Retirement[] = [];
    this.drainChain = this.drainChain.then(async () => {
      recorded = await this.drainOnce();
    });
    await this.drainChain;
    return recorded;
  }

  async liveRead(table: string, rowId: string): Promise<LiveRead> {
    if (table !== "subscriptions") {
      throw new Error(`Rowtruth v1 only reads subscriptions, not ${table}`);
    }
    const row = await this.adapter.readRecord(table, rowId);
    return {
      table,
      rowId,
      row,
      readAt: new Date(),
    };
  }

  /**
   * Catch up on row changes, then read the live subscription before any answer.
   * Live read is the backstop if the change stream has not retired memories yet.
   */
  async contextForCustomer(
    customerId: string,
    options: { catchUp?: boolean } = {},
  ): Promise<AgentContext> {
    if (options.catchUp !== false) {
      await this.catchUp();
    }

    const liveRow = await this.adapter.readSubscriptionByCustomer(customerId);
    const live: LiveRead = {
      table: "subscriptions",
      rowId: liveRow ? String(liveRow.id) : "",
      row: liveRow,
      readAt: new Date(),
    };

    const linked = liveRow
      ? this.store.memoriesLinkedTo("subscriptions", String(liveRow.id))
      : [];

    return {
      customerId,
      live,
      activeMemories: linked.filter((memory) => memory.status === "active"),
      retiredMemories: linked.filter((memory) => memory.status === "retired"),
    };
  }

  private async drainOnce(): Promise<Retirement[]> {
    const pending = await this.adapter.drainChanges();
    const recorded: Retirement[] = [];
    for (const change of pending) {
      recorded.push(...this.applyChange(change));
    }
    return recorded;
  }

  private applyChange(change: RowChange): Retirement[] {
    const reason = retirementReason(change);
    return this.store.retireLinked(
      change.tableName,
      change.rowId,
      reason,
      change.id,
    );
  }
}

function resolveAdapter(options: RowtruthOptions): DatabaseAdapter {
  if (options.adapter) {
    return options.adapter;
  }
  if (options.pool && options.connectionString) {
    return new PostgresAdapter({
      pool: options.pool,
      connectionString: options.connectionString,
    });
  }
  throw new Error(
    "Rowtruth needs an adapter, or a Postgres pool and connectionString",
  );
}
