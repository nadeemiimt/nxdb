import type pg from "pg";
import {
  applySchema,
  createListenClient,
  mapChange,
  readSubscriptionByCustomer,
  readSubscriptionById,
} from "./db.js";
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
  pool: pg.Pool;
  connectionString: string;
  store?: MemoryStore;
};

/**
 * Watches declared Postgres rows, retires dependent memories when those rows
 * change, and reads the live row before the agent answers.
 */
export class Rowtruth {
  readonly store: MemoryStore;
  private readonly pool: pg.Pool;
  private readonly connectionString: string;
  private listenClient: pg.Client | null = null;
  private drainChain: Promise<void> = Promise.resolve();
  private watching = false;

  constructor(options: RowtruthOptions) {
    this.pool = options.pool;
    this.connectionString = options.connectionString;
    this.store = options.store ?? new MemoryStore();
  }

  async migrate(): Promise<void> {
    await applySchema(this.pool);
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
    this.listenClient = await createListenClient(this.connectionString);
    this.listenClient.on("notification", () => {
      void this.catchUp();
    });
    await this.listenClient.query("LISTEN rowtruth_changes");
    this.watching = true;
    await this.catchUp();
  }

  async stopWatching(): Promise<void> {
    this.watching = false;
    if (this.listenClient) {
      await this.listenClient.end();
      this.listenClient = null;
    }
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
    const row = await readSubscriptionById(this.pool, rowId);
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

    const liveRow = await readSubscriptionByCustomer(this.pool, customerId);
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
    const client = await this.pool.connect();
    const recorded: Retirement[] = [];
    try {
      await client.query("BEGIN");
      const pending = await client.query(
        `SELECT id, table_name, row_id, op, old_row, new_row, changed_at
         FROM row_changes
         WHERE processed_at IS NULL
         ORDER BY id
         FOR UPDATE SKIP LOCKED`,
      );

      for (const raw of pending.rows) {
        const change = mapChange(raw);
        recorded.push(...this.applyChange(change));
        await client.query(
          `UPDATE row_changes SET processed_at = now() WHERE id = $1`,
          [change.id],
        );
      }

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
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
