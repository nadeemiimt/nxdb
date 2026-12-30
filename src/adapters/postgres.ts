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
import { assertIdent, quotePgIdent } from "../ident.js";
import { listenUrlFor } from "../pool.js";
import type {
  PostgresRlsContext,
  RecordPatch,
  RowChange,
  SubscriptionRow,
} from "../types.js";
import { mapGenericRecord } from "./mapping.js";
import type { ChangeListener, DatabaseAdapter } from "./types.js";

export type PostgresAdapterOptions = {
  pool: pg.Pool;
  connectionString: string;
  /** Session or direct URL for LISTEN. Required when connectionString is a transaction pooler. */
  listenConnectionString?: string;
  sourceId?: string;
  rls?: PostgresRlsContext;
  /**
   * `listen` uses NOTIFY/LISTEN. `external` skips LISTEN so a webhook or
   * Realtime wake-up can call Rowtruth.wakeUp(); live-read remains the backstop.
   */
  wakeup?: "listen" | "external";
};

type Queryable = {
  query: pg.Pool["query"];
};

/**
 * Postgres adapter. A trigger writes `row_changes` and NOTIFY `rowtruth_changes`.
 * LISTEN is the wake-up; drain reads the durable change table.
 * Live reads honor RLS when the app supplies a role or JWT claims.
 */
export class PostgresAdapter implements DatabaseAdapter {
  readonly kind = "postgres" as const;
  readonly changeFeed = "postgres-notify" as const;
  readonly sourceId: string;
  readonly feedCanLag = false;

  private readonly pool: pg.Pool;
  private readonly connectionString: string;
  private readonly listenConnectionString?: string;
  private readonly rls?: PostgresRlsContext;
  private readonly wakeup: "listen" | "external";
  private readonly declared = new Set<string>(["subscriptions"]);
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
    this.listenConnectionString = options.listenConnectionString;
    this.sourceId = options.sourceId?.trim() || "postgres";
    this.rls = options.rls;
    this.wakeup = options.wakeup ?? "listen";
  }

  declaredTables(): string[] {
    return [...this.declared];
  }

  async ping(): Promise<boolean> {
    return pingDatabase(this.pool);
  }

  async migrate(): Promise<void> {
    await applySchema(this.pool);
  }

  async declareTable(table: string): Promise<void> {
    const name = assertIdent(table, "table");
    this.declared.add(name);
    if (name === "subscriptions") {
      return;
    }
    const ident = quotePgIdent(name);
    await this.pool.query(`
      DROP TRIGGER IF EXISTS rowtruth_${name}_change ON ${ident};
      CREATE TRIGGER rowtruth_${name}_change
      AFTER INSERT OR UPDATE OR DELETE ON ${ident}
      FOR EACH ROW
      EXECUTE FUNCTION rowtruth_capture_declared_change();
    `);
  }

  async readRecord(
    table: string,
    rowId: string,
  ): Promise<SubscriptionRow | null> {
    this.requireDeclared(table);
    if (table === "subscriptions") {
      return this.withRls((db) => readSubscriptionById(db, rowId));
    }
    return this.withRls(async (db) => {
      const result = await db.query(
        `SELECT * FROM ${quotePgIdent(table)} WHERE id::text = $1`,
        [rowId],
      );
      return result.rows[0] ? mapGenericRecord(result.rows[0]) : null;
    });
  }

  async updateRecord(
    table: string,
    rowId: string,
    patch: RecordPatch,
  ): Promise<SubscriptionRow> {
    this.requireDeclared(table);
    if (table === "subscriptions") {
      return this.withRls((db) =>
        updateSubscriptionById(db, rowId, patch),
      );
    }
    const fields = collectPatchFields(patch);
    const assignments: string[] = [];
    const values: unknown[] = [rowId];
    for (const [column, value] of Object.entries(fields)) {
      values.push(value);
      assignments.push(`${quotePgIdent(column)} = $${values.length}`);
    }
    if (assignments.length === 0) {
      throw new Error("A record update needs a plan, status, or fields");
    }
    return this.withRls(async (db) => {
      const result = await db.query(
        `UPDATE ${quotePgIdent(table)}
         SET ${assignments.join(", ")}
         WHERE id::text = $1
         RETURNING *`,
        values,
      );
      if (!result.rows[0]) {
        throw new Error(`No ${table} row ${rowId}`);
      }
      return mapGenericRecord(result.rows[0]);
    });
  }

  async readSubscriptionByCustomer(
    customerId: string,
  ): Promise<SubscriptionRow | null> {
    return this.withRls((db) =>
      readSubscriptionByCustomer(db, customerId),
    );
  }

  async startWatching(onHint: () => unknown): Promise<void> {
    if (this.watching) {
      return;
    }
    if (this.wakeup === "listen") {
      const listenUrl = listenUrlFor({
        connectionString: this.connectionString,
        listenConnectionString: this.listenConnectionString,
      });
      this.listenClient = await createListenClient(listenUrl);
      this.listenClient.on("notification", () => {
        onHint();
      });
      await this.listenClient.query("LISTEN rowtruth_changes");
    }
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

  private requireDeclared(table: string): void {
    if (!this.declared.has(table)) {
      throw new Error(
        `Table ${table} is not declared on source ${this.sourceId}. Declare it before watching or reading.`,
      );
    }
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
        change.source = this.sourceId;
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

  /**
   * Run a live read or write with the app-supplied role and JWT claims so
   * existing Postgres RLS policies apply. Does not invent a second policy language.
   */
  private async withRls<T>(fn: (db: Queryable) => Promise<T>): Promise<T> {
    if (!this.rls?.role && !this.rls?.jwtClaims && !this.rls?.jwtClaimSub) {
      return fn(this.pool);
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      if (this.rls.role) {
        await client.query(`SET LOCAL ROLE ${quotePgIdent(this.rls.role)}`);
      }
      if (this.rls.jwtClaims) {
        await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
          JSON.stringify(this.rls.jwtClaims),
        ]);
      }
      const sub =
        this.rls.jwtClaimSub ??
        (typeof this.rls.jwtClaims?.sub === "string"
          ? this.rls.jwtClaims.sub
          : undefined);
      if (sub) {
        await client.query(
          `SELECT set_config('request.jwt.claim.sub', $1, true)`,
          [sub],
        );
      }
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}

function collectPatchFields(patch: RecordPatch): Record<string, unknown> {
  const fields: Record<string, unknown> = { ...(patch.fields ?? {}) };
  if (patch.plan != null) {
    fields.plan = patch.plan;
  }
  if (patch.status != null) {
    fields.status = patch.status;
  }
  for (const key of Object.keys(fields)) {
    assertIdent(key, "column");
  }
  return fields;
}
