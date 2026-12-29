import cassandra from "cassandra-driver";
import { assertIdent, quoteCassandraIdent } from "../ident.js";
import type { RecordPatch, RowChange, SubscriptionRow } from "../types.js";
import { ChangeBuffer, startInterval, type PollHandle } from "./change-buffer.js";
import {
  mapGenericRecord,
  mapSubscriptionFields,
  parseJsonRecord,
  rowsEqual,
  snapshotRow,
} from "./mapping.js";
import type { ChangeListener, DatabaseAdapter } from "./types.js";

const { Client, types } = cassandra;

export type CassandraAdapterOptions = {
  contactPoints?: string[];
  localDataCenter?: string;
  keyspace?: string;
  pollIntervalMs?: number;
  sourceId?: string;
};

/**
 * Cassandra adapter.
 * Cassandra has no LISTEN/NOTIFY and no built-in row-change feed like Postgres.
 * Writers that use this adapter append a change-log row in the same path.
 * A live-row poll catches writes that skipped the log, at poll-interval lag.
 */
export class CassandraAdapter implements DatabaseAdapter {
  readonly kind = "cassandra" as const;
  readonly changeFeed = "cassandra-change-log+poll" as const;
  readonly sourceId: string;
  readonly feedCanLag = true;

  private readonly contactPoints: string[];
  private readonly localDataCenter: string;
  private readonly keyspace: string;
  private readonly pollIntervalMs: number;
  private readonly declared = new Set<string>(["subscriptions"]);
  private client: cassandra.Client | null = null;
  private watching = false;
  private closed = false;
  private stopPoll: PollHandle | null = null;
  private onHint: (() => unknown) | null = null;
  private lastChangeId: cassandra.types.TimeUuid | null = null;
  private readonly buffer = new ChangeBuffer();
  private readonly snapshots = new Map<string, Record<string, unknown>>();
  private nextLocalId = 1;

  constructor(options: CassandraAdapterOptions = {}) {
    this.contactPoints = options.contactPoints ?? cassandraContactPoints();
    this.localDataCenter =
      options.localDataCenter?.trim() || cassandraLocalDataCenter();
    this.keyspace = options.keyspace?.trim() || cassandraKeyspace();
    this.pollIntervalMs = options.pollIntervalMs ?? 250;
    this.sourceId = options.sourceId?.trim() || "cassandra";
  }

  declaredTables(): string[] {
    return [...this.declared];
  }

  async declareTable(table: string): Promise<void> {
    this.declared.add(assertIdent(table, "table"));
  }

  async ping(): Promise<boolean> {
    try {
      const client = await this.connect(false);
      await client.execute("SELECT release_version FROM system.local");
      return true;
    } catch {
      return false;
    }
  }

  async migrate(): Promise<void> {
    const client = await this.connect(false);
    await client.execute(`
      CREATE KEYSPACE IF NOT EXISTS ${this.keyspace}
      WITH replication = {'class': 'SimpleStrategy', 'replication_factor': 1}
    `);
    await client.execute(`USE ${this.keyspace}`);
    this.keyspaceReady = true;
    await client.execute(`
      CREATE TABLE IF NOT EXISTS subscriptions (
        id text PRIMARY KEY,
        customer_id text,
        plan text,
        status text,
        updated_at timestamp
      )
    `);
    await client.execute(`
      CREATE TABLE IF NOT EXISTS subscriptions_by_customer (
        customer_id text PRIMARY KEY,
        id text,
        plan text,
        status text,
        updated_at timestamp
      )
    `);
    await client.execute(`
      CREATE TABLE IF NOT EXISTS row_changes (
        bucket text,
        change_id timeuuid,
        table_name text,
        row_id text,
        op text,
        old_row text,
        new_row text,
        changed_at timestamp,
        PRIMARY KEY (bucket, change_id)
      )
    `);
    await client.execute(`
      CREATE TABLE IF NOT EXISTS counters (
        name text PRIMARY KEY,
        seq counter
      )
    `);
  }

  async readRecord(
    table: string,
    rowId: string,
  ): Promise<SubscriptionRow | null> {
    this.requireDeclared(table);
    if (table !== "subscriptions") {
      const client = await this.connect();
      const result = await client.execute(
        `SELECT * FROM ${quoteCassandraIdent(table)} WHERE id = ?`,
        [rowId],
        { prepare: true },
      );
      return result.rows[0]
        ? mapGenericRecord(cassandraRowToRecord(result.rows[0]))
        : null;
    }
    const client = await this.connect();
    const result = await client.execute(
      `SELECT id, customer_id, plan, status, updated_at
       FROM subscriptions WHERE id = ?`,
      [rowId],
      { prepare: true },
    );
    return result.rows[0] ? mapCassandraRow(result.rows[0]) : null;
  }

  async updateRecord(
    table: string,
    rowId: string,
    patch: RecordPatch,
  ): Promise<SubscriptionRow> {
    this.requireDeclared(table);
    if (table !== "subscriptions") {
      return this.updateGeneric(table, rowId, patch);
    }
    if (patch.plan == null && patch.status == null) {
      throw new Error("A record update needs a plan or status");
    }
    const current = await this.readRecord(table, rowId);
    if (!current) {
      throw new Error(`No subscriptions row ${rowId}`);
    }
    const next: SubscriptionRow = {
      ...current,
      plan: patch.plan ?? current.plan,
      status: patch.status ?? current.status,
      updatedAt: new Date(),
    };
    await this.writeRowAndChange(current, next, "UPDATE");
    return next;
  }

  async readSubscriptionByCustomer(
    customerId: string,
  ): Promise<SubscriptionRow | null> {
    const client = await this.connect();
    const lookup = await client.execute(
      `SELECT id FROM subscriptions_by_customer WHERE customer_id = ?`,
      [customerId],
      { prepare: true },
    );
    const rowId = lookup.rows[0]?.get("id");
    if (!rowId) {
      return null;
    }
    return this.readRecord("subscriptions", String(rowId));
  }

  async startWatching(onHint: () => unknown): Promise<void> {
    if (this.watching) {
      return;
    }
    this.onHint = onHint;
    await this.captureSnapshots();
    this.lastChangeId = types.TimeUuid.now();
    this.stopPoll = startInterval(this.pollIntervalMs, async () => {
      const found = await this.pollChanges();
      if (found) {
        await this.onHint?.();
      }
    });
    this.watching = true;
  }

  async stopWatching(): Promise<void> {
    this.watching = false;
    this.onHint = null;
    if (this.stopPoll) {
      this.stopPoll.stop();
      await this.stopPoll.idle();
      this.stopPoll = null;
    }
  }

  async drainChanges(): Promise<RowChange[]> {
    await this.pollChanges();
    return this.buffer.drain().map((change) => ({
      ...change,
      source: change.source ?? this.sourceId,
    }));
  }

  async observeRecord(
    table: string,
    rowId: string,
    listener: ChangeListener,
  ): Promise<() => void> {
    return this.buffer.observe(table, rowId, listener);
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.stopWatching();
    if (this.client) {
      await this.client.shutdown();
      this.client = null;
    }
  }

  async reset(): Promise<void> {
    const client = await this.connect();
    await client.execute("TRUNCATE subscriptions");
    await client.execute("TRUNCATE subscriptions_by_customer");
    await client.execute("TRUNCATE row_changes");
    this.snapshots.clear();
    this.buffer.drain();
    this.lastChangeId = types.TimeUuid.now();
    this.nextLocalId = 1;
  }

  async insertSubscription(
    customerId: string,
    plan: string,
    status = "active",
  ): Promise<SubscriptionRow> {
    const id = await this.nextId();
    const row: SubscriptionRow = {
      id,
      customerId,
      plan,
      status,
      updatedAt: new Date(),
    };
    await this.writeRowAndChange(null, row, "INSERT");
    return row;
  }

  async changePlanOutsideConversation(
    customerId: string,
    plan: string,
  ): Promise<SubscriptionRow> {
    const current = await this.readSubscriptionByCustomer(customerId);
    if (!current) {
      throw new Error(`No subscription for customer ${customerId}`);
    }
    const next: SubscriptionRow = {
      ...current,
      plan,
      updatedAt: new Date(),
    };
    await this.writeRowAndChange(current, next, "UPDATE");
    return next;
  }

  /** Direct CQL write that skips the change log. Polling is the only detector. */
  async updatePlanWithoutChangeLog(
    customerId: string,
    plan: string,
  ): Promise<SubscriptionRow> {
    const current = await this.readSubscriptionByCustomer(customerId);
    if (!current) {
      throw new Error(`No subscription for customer ${customerId}`);
    }
    const client = await this.connect();
    const updatedAt = new Date();
    await client.execute(
      `UPDATE subscriptions SET plan = ?, updated_at = ? WHERE id = ?`,
      [plan, updatedAt, String(current.id)],
      { prepare: true },
    );
    await client.execute(
      `UPDATE subscriptions_by_customer SET plan = ?, updated_at = ? WHERE customer_id = ?`,
      [plan, updatedAt, customerId],
      { prepare: true },
    );
    return { ...current, plan, updatedAt };
  }

  private async writeRowAndChange(
    previous: SubscriptionRow | null,
    next: SubscriptionRow,
    op: "INSERT" | "UPDATE" | "DELETE",
  ): Promise<void> {
    const client = await this.connect();
    const changeId = types.TimeUuid.now();
    const queries = [
      {
        query: `INSERT INTO subscriptions (id, customer_id, plan, status, updated_at)
                VALUES (?, ?, ?, ?, ?)`,
        params: [
          String(next.id),
          next.customerId,
          next.plan,
          next.status,
          next.updatedAt,
        ],
      },
      {
        query: `INSERT INTO subscriptions_by_customer
                (customer_id, id, plan, status, updated_at)
                VALUES (?, ?, ?, ?, ?)`,
        params: [
          next.customerId,
          String(next.id),
          next.plan,
          next.status,
          next.updatedAt,
        ],
      },
      {
        query: `INSERT INTO row_changes
                (bucket, change_id, table_name, row_id, op, old_row, new_row, changed_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          "subscriptions",
          changeId,
          "subscriptions",
          String(next.id),
          op,
          previous ? JSON.stringify(snapshotRow(previous)) : null,
          JSON.stringify(snapshotRow(next)),
          next.updatedAt,
        ],
      },
    ];
    // Logged batch is the same application path. It is not a SQL transaction,
    // and Cassandra still does not notify listeners by itself.
    await client.batch(queries, { prepare: true, logged: true });
  }

  private requireDeclared(table: string): void {
    if (!this.declared.has(table)) {
      throw new Error(
        `Table ${table} is not declared on source ${this.sourceId}. Declare it before watching or reading.`,
      );
    }
  }

  private async updateGeneric(
    table: string,
    rowId: string,
    patch: RecordPatch,
  ): Promise<SubscriptionRow> {
    const current = await this.readRecord(table, rowId);
    if (!current) {
      throw new Error(`No ${table} row ${rowId}`);
    }
    const fields: Record<string, unknown> = {
      ...(current.fields ?? {}),
      ...(patch.fields ?? {}),
    };
    if (patch.plan != null) {
      fields.plan = patch.plan;
    }
    if (patch.status != null) {
      fields.status = patch.status;
    }
    const columns = Object.keys(fields).filter((key) => key !== "id");
    if (columns.length === 0) {
      throw new Error("A record update needs a plan, status, or fields");
    }
    const client = await this.connect();
    const assignments = columns.map(
      (column) => `${quoteCassandraIdent(column)} = ?`,
    );
    await client.execute(
      `UPDATE ${quoteCassandraIdent(table)} SET ${assignments.join(", ")} WHERE id = ?`,
      [...columns.map((column) => fields[column]), rowId],
      { prepare: true },
    );
    const next = await this.readRecord(table, rowId);
    if (!next) {
      throw new Error(`No ${table} row ${rowId} after write`);
    }
    return next;
  }

  private async pollChanges(): Promise<boolean> {
    if (this.closed || !this.client) {
      return false;
    }
    const fromLog = await this.pollChangeLog();
    const fromLive = await this.pollLiveRows();
    let fromDeclared = false;
    for (const table of this.declared) {
      if (table === "subscriptions") {
        continue;
      }
      if (await this.pollGenericTable(table)) {
        fromDeclared = true;
      }
    }
    return fromLog || fromLive || fromDeclared;
  }

  private async pollGenericTable(table: string): Promise<boolean> {
    const client = await this.connect();
    const result = await client.execute(
      `SELECT * FROM ${quoteCassandraIdent(table)}`,
    );
    const seen = new Set<string>();
    let found = false;
    for (const raw of result.rows) {
      const row = mapGenericRecord(cassandraRowToRecord(raw));
      const rowId = String(row.id);
      const snapKey = `${table}\0${rowId}`;
      seen.add(snapKey);
      const next = snapshotRow(row);
      const previous = this.snapshots.get(snapKey) ?? null;
      if (!previous) {
        this.snapshots.set(snapKey, next);
        continue;
      }
      if (!rowsEqual(previous, next)) {
        this.snapshots.set(snapKey, next);
        this.buffer.push({
          source: this.sourceId,
          tableName: table,
          rowId,
          op: "UPDATE",
          oldRow: previous,
          newRow: next,
          changedAt: new Date(),
        });
        found = true;
      }
    }
    for (const [snapKey, previous] of this.snapshots) {
      if (!snapKey.startsWith(`${table}\0`) || seen.has(snapKey)) {
        continue;
      }
      this.snapshots.delete(snapKey);
      this.buffer.push({
        source: this.sourceId,
        tableName: table,
        rowId: snapKey.slice(table.length + 1),
        op: "DELETE",
        oldRow: previous,
        newRow: null,
        changedAt: new Date(),
      });
      found = true;
    }
    return found;
  }

  private async pollChangeLog(): Promise<boolean> {
    const client = await this.connect();
    const result = this.lastChangeId
      ? await client.execute(
          `SELECT change_id, table_name, row_id, op, old_row, new_row, changed_at
           FROM row_changes
           WHERE bucket = ? AND change_id > ?`,
          ["subscriptions", this.lastChangeId],
          { prepare: true },
        )
      : await client.execute(
          `SELECT change_id, table_name, row_id, op, old_row, new_row, changed_at
           FROM row_changes
           WHERE bucket = ?`,
          ["subscriptions"],
          { prepare: true },
        );

    let found = false;
    for (const raw of result.rows) {
      const changeId = raw.get("change_id") as cassandra.types.TimeUuid;
      this.lastChangeId = changeId;
      const rowId = String(raw.get("row_id"));
      const newRow = parseJsonRecord(raw.get("new_row"));
      if (newRow) {
        this.snapshots.set(rowId, newRow);
      } else {
        this.snapshots.delete(rowId);
      }
      this.buffer.push({
        id: this.nextLocalId++,
        tableName: String(raw.get("table_name")),
        rowId,
        op: raw.get("op") as RowChange["op"],
        oldRow: parseJsonRecord(raw.get("old_row")),
        newRow,
        changedAt: raw.get("changed_at")
          ? new Date(raw.get("changed_at"))
          : new Date(),
      });
      found = true;
    }
    return found;
  }

  private async pollLiveRows(): Promise<boolean> {
    const client = await this.connect();
    const result = await client.execute(
      `SELECT id, customer_id, plan, status, updated_at FROM subscriptions`,
    );
    const seen = new Set<string>();
    let found = false;

    for (const raw of result.rows) {
      const row = mapCassandraRow(raw);
      const rowId = String(row.id);
      seen.add(rowId);
      const next = snapshotRow(row);
      const previous = this.snapshots.get(rowId) ?? null;
      if (!previous) {
        this.snapshots.set(rowId, next);
        this.buffer.push({
          tableName: "subscriptions",
          rowId,
          op: "INSERT",
          oldRow: null,
          newRow: next,
          changedAt: new Date(),
        });
        found = true;
        continue;
      }
      if (!rowsEqual(previous, next)) {
        this.snapshots.set(rowId, next);
        this.buffer.push({
          tableName: "subscriptions",
          rowId,
          op: "UPDATE",
          oldRow: previous,
          newRow: next,
          changedAt: new Date(),
        });
        found = true;
      }
    }

    for (const [rowId, previous] of this.snapshots) {
      if (seen.has(rowId)) {
        continue;
      }
      this.snapshots.delete(rowId);
      this.buffer.push({
        tableName: "subscriptions",
        rowId,
        op: "DELETE",
        oldRow: previous,
        newRow: null,
        changedAt: new Date(),
      });
      found = true;
    }

    return found;
  }

  private async captureSnapshots(): Promise<void> {
    this.snapshots.clear();
    const client = await this.connect();
    const result = await client.execute(
      `SELECT id, customer_id, plan, status, updated_at FROM subscriptions`,
    );
    for (const raw of result.rows) {
      const row = mapCassandraRow(raw);
      this.snapshots.set(String(row.id), snapshotRow(row));
    }
    for (const table of this.declared) {
      if (table === "subscriptions") {
        continue;
      }
      const generic = await client.execute(
        `SELECT * FROM ${quoteCassandraIdent(table)}`,
      );
      for (const raw of generic.rows) {
        const row = mapGenericRecord(cassandraRowToRecord(raw));
        this.snapshots.set(`${table}\0${String(row.id)}`, snapshotRow(row));
      }
    }
  }

  private async nextId(): Promise<string> {
    const client = await this.connect();
    await client.execute(
      `UPDATE counters SET seq = seq + 1 WHERE name = ?`,
      ["subscriptions"],
      { prepare: true },
    );
    const result = await client.execute(
      `SELECT seq FROM counters WHERE name = ?`,
      ["subscriptions"],
      { prepare: true },
    );
    const seq = result.rows[0]?.get("seq");
    return String(seq ?? 1);
  }

  private keyspaceReady = false;

  private async connect(useKeyspace = true): Promise<cassandra.Client> {
    if (this.closed) {
      throw new Error("Cassandra adapter is closed");
    }
    if (!this.client) {
      this.client = new Client({
        contactPoints: this.contactPoints,
        localDataCenter: this.localDataCenter,
        socketOptions: { connectTimeout: 2000 },
      });
      await this.client.connect();
    }
    if (useKeyspace) {
      if (!this.keyspaceReady) {
        await this.client.execute(`USE ${this.keyspace}`);
        this.keyspaceReady = true;
      }
    }
    return this.client;
  }
}

export function cassandraContactPoints(
  fallback = ["127.0.0.1"],
): string[] {
  const raw = process.env.CASSANDRA_CONTACT_POINTS?.trim();
  return raw ? raw.split(",").map((part) => part.trim()) : fallback;
}

export function cassandraLocalDataCenter(
  fallback = "datacenter1",
): string {
  return process.env.CASSANDRA_LOCAL_DC?.trim() || fallback;
}

export function cassandraKeyspace(fallback = "rowtruth_test"): string {
  return process.env.CASSANDRA_KEYSPACE?.trim() || fallback;
}

function mapCassandraRow(row: cassandra.types.Row): SubscriptionRow {
  return mapSubscriptionFields({
    id: String(row.get("id")),
    customerId: row.get("customer_id"),
    plan: row.get("plan"),
    status: row.get("status"),
    updatedAt: row.get("updated_at"),
  });
}

function cassandraRowToRecord(row: cassandra.types.Row): Record<string, unknown> {
  const record: Record<string, unknown> = {};
  for (const key of row.keys()) {
    record[key] = row.get(key);
  }
  return record;
}
