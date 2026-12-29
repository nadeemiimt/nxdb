import type pg from "pg";
import {
  applySchema,
  createListenClient,
  mapChange,
  pingDatabase,
  readSubscriptionByCustomer,
  readSubscriptionById,
  updateSubscriptionById,
} from "../db.js";
import type { RecordPatch, RowChange, SubscriptionRow } from "../types.js";
import type { ChangeListener, DatabaseAdapter } from "./types.js";

export type PostgresAdapterOptions = {
  pool: pg.Pool;
  connectionString: string;
};

/**
 * Postgres adapter. A trigger writes `row_changes` and NOTIFY `rowtruth_changes`.
 * LISTEN is the wake-up; drain reads the durable change table.
 */
export class PostgresAdapter implements DatabaseAdapter {
  readonly kind = "postgres" as const;
  readonly changeFeed = "postgres-notify" as const;

  private readonly pool: pg.Pool;
  private readonly connectionString: string;
  private listenClient: pg.Client | null = null;
  private watching = false;
  private drainChain: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<{
    table: string;
    rowId: string;
    listener: ChangeListener;
  }>();

  constructor(options: PostgresAdapterOptions) {
    this.pool = options.pool;
    this.connectionString = options.connectionString;
  }

  async ping(): Promise<boolean> {
    return pingDatabase(this.pool);
  }

  async migrate(): Promise<void> {
    await applySchema(this.pool);
  }

  async readRecord(
    table: string,
    rowId: string,
  ): Promise<SubscriptionRow | null> {
    if (table !== "subscriptions") {
      throw new Error(`Postgres adapter reads subscriptions, not ${table}`);
    }
    return readSubscriptionById(this.pool, rowId);
  }

  async updateRecord(
    table: string,
    rowId: string,
    patch: RecordPatch,
  ): Promise<SubscriptionRow> {
    if (table !== "subscriptions") {
      throw new Error(`Postgres adapter writes subscriptions, not ${table}`);
    }
    return updateSubscriptionById(this.pool, rowId, patch);
  }

  async readSubscriptionByCustomer(
    customerId: string,
  ): Promise<SubscriptionRow | null> {
    return readSubscriptionByCustomer(this.pool, customerId);
  }

  async startWatching(onHint: () => void): Promise<void> {
    if (this.watching) {
      return;
    }
    this.listenClient = await createListenClient(this.connectionString);
    this.listenClient.on("notification", () => {
      onHint();
    });
    await this.listenClient.query("LISTEN rowtruth_changes");
    this.watching = true;
  }

  async stopWatching(): Promise<void> {
    this.watching = false;
    if (this.listenClient) {
      await this.listenClient.end();
      this.listenClient = null;
    }
  }

  async drainChanges(): Promise<RowChange[]> {
    let recorded: RowChange[] = [];
    this.drainChain = this.drainChain.then(async () => {
      recorded = await this.drainOnce();
    });
    await this.drainChain;
    for (const change of recorded) {
      this.notifyListeners(change);
    }
    return recorded;
  }

  async observeRecord(
    table: string,
    rowId: string,
    listener: ChangeListener,
  ): Promise<() => void> {
    const entry = { table, rowId, listener };
    this.listeners.add(entry);
    return () => {
      this.listeners.delete(entry);
    };
  }

  async close(): Promise<void> {
    await this.stopWatching();
  }

  private notifyListeners(change: RowChange): void {
    for (const entry of this.listeners) {
      if (entry.table === change.tableName && entry.rowId === change.rowId) {
        entry.listener(change);
      }
    }
  }

  private async drainOnce(): Promise<RowChange[]> {
    const client = await this.pool.connect();
    const recorded: RowChange[] = [];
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
        recorded.push(change);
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
}
