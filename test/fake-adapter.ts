import { ChangeBuffer } from "../src/adapters/change-buffer.js";
import type { DatabaseAdapter } from "../src/adapters/types.js";
import type { RecordPatch, RowChange, SubscriptionRow } from "../src/types.js";
import { mapGenericRecord, snapshotRow } from "../src/adapters/mapping.js";

/** In-memory adapter for agent-tool tests that do not need a real database. */
export class FakeAdapter implements DatabaseAdapter {
  readonly kind: "postgres" | "mongodb" | "sqlserver" | "cassandra";
  readonly changeFeed:
    | "postgres-notify"
    | "mongodb-change-stream"
    | "mongodb-poll"
    | "sqlserver-change-tracking"
    | "cassandra-change-log+poll";
  readonly sourceId: string;
  readonly feedCanLag: boolean;

  private readonly rows = new Map<string, SubscriptionRow>();
  private readonly extra = new Map<string, Map<string, Record<string, unknown>>>();
  private readonly byCustomer = new Map<string, string>();
  private readonly buffer = new ChangeBuffer();
  private readonly declared = new Set<string>(["subscriptions"]);
  private nextId = 1;
  private watching = false;

  constructor(
    options: {
      sourceId?: string;
      kind?: FakeAdapter["kind"];
      feedCanLag?: boolean;
    } = {},
  ) {
    this.kind = options.kind ?? "postgres";
    this.sourceId = options.sourceId?.trim() || this.kind;
    this.feedCanLag = options.feedCanLag ?? this.kind !== "postgres";
    this.changeFeed =
      this.kind === "mongodb"
        ? this.feedCanLag
          ? "mongodb-poll"
          : "mongodb-change-stream"
        : this.kind === "sqlserver"
          ? "sqlserver-change-tracking"
          : this.kind === "cassandra"
            ? "cassandra-change-log+poll"
            : "postgres-notify";
  }

  declaredTables(): string[] {
    return [...this.declared];
  }

  async declareTable(table: string): Promise<void> {
    this.declared.add(table);
    if (!this.extra.has(table) && table !== "subscriptions") {
      this.extra.set(table, new Map());
    }
  }

  async ping(): Promise<boolean> {
    return true;
  }

  async migrate(): Promise<void> {
    return;
  }

  async insert(customerId: string, plan: string, status = "active"): Promise<SubscriptionRow> {
    const id = String(this.nextId++);
    const row: SubscriptionRow = {
      id,
      customerId,
      plan,
      status,
      updatedAt: new Date(),
    };
    this.rows.set(id, row);
    this.byCustomer.set(customerId, id);
    this.buffer.push({
      source: this.sourceId,
      tableName: "subscriptions",
      rowId: id,
      op: "INSERT",
      oldRow: null,
      newRow: snapshotRow(row),
      changedAt: row.updatedAt,
    });
    return { ...row };
  }

  async insertGeneric(
    table: string,
    rowId: string,
    fields: Record<string, unknown>,
  ): Promise<SubscriptionRow> {
    await this.declareTable(table);
    const stored = { id: rowId, ...fields };
    this.extra.get(table)?.set(rowId, stored);
    const row = mapGenericRecord(stored);
    this.buffer.push({
      source: this.sourceId,
      tableName: table,
      rowId,
      op: "INSERT",
      oldRow: null,
      newRow: snapshotRow(row),
      changedAt: new Date(),
    });
    return row;
  }

  async readRecord(
    table: string,
    rowId: string,
  ): Promise<SubscriptionRow | null> {
    if (!this.declared.has(table)) {
      throw new Error(`Table ${table} is not declared on source ${this.sourceId}`);
    }
    if (table === "subscriptions") {
      const row = this.rows.get(rowId);
      return row ? { ...row } : null;
    }
    const raw = this.extra.get(table)?.get(rowId);
    return raw ? mapGenericRecord(raw) : null;
  }

  async updateRecord(
    table: string,
    rowId: string,
    patch: RecordPatch,
  ): Promise<SubscriptionRow> {
    if (!this.declared.has(table)) {
      throw new Error(`Table ${table} is not declared on source ${this.sourceId}`);
    }
    if (table !== "subscriptions") {
      const current = this.extra.get(table)?.get(rowId);
      if (!current) {
        throw new Error(`No ${table} row ${rowId}`);
      }
      const next = {
        ...current,
        ...(patch.fields ?? {}),
        ...(patch.plan != null ? { plan: patch.plan } : {}),
        ...(patch.status != null ? { status: patch.status } : {}),
      };
      this.extra.get(table)?.set(rowId, next);
      const mapped = mapGenericRecord(next);
      this.buffer.push({
        source: this.sourceId,
        tableName: table,
        rowId,
        op: "UPDATE",
        oldRow: snapshotRow(mapGenericRecord(current)),
        newRow: snapshotRow(mapped),
        changedAt: new Date(),
      });
      return mapped;
    }
    if (patch.plan == null && patch.status == null) {
      throw new Error("A record update needs a plan or status");
    }
    const current = this.rows.get(rowId);
    if (!current) {
      throw new Error(`No subscriptions row ${rowId}`);
    }
    const next: SubscriptionRow = {
      ...current,
      plan: patch.plan ?? current.plan,
      status: patch.status ?? current.status,
      updatedAt: new Date(),
    };
    this.rows.set(rowId, next);
    this.buffer.push({
      source: this.sourceId,
      tableName: "subscriptions",
      rowId,
      op: "UPDATE",
      oldRow: snapshotRow(current),
      newRow: snapshotRow(next),
      changedAt: next.updatedAt,
    });
    return { ...next };
  }

  /** Direct write that skips the change buffer, to test the live-read backstop. */
  async updateWithoutChangeLog(
    rowId: string,
    patch: RecordPatch,
  ): Promise<SubscriptionRow> {
    const current = this.rows.get(rowId);
    if (!current) {
      throw new Error(`No subscriptions row ${rowId}`);
    }
    const next: SubscriptionRow = {
      ...current,
      plan: patch.plan ?? current.plan,
      status: patch.status ?? current.status,
      updatedAt: new Date(),
    };
    this.rows.set(rowId, next);
    return { ...next };
  }

  async readSubscriptionByCustomer(
    customerId: string,
  ): Promise<SubscriptionRow | null> {
    const rowId = this.byCustomer.get(customerId);
    return rowId ? this.readRecord("subscriptions", rowId) : null;
  }

  async startWatching(_onHint: () => unknown): Promise<void> {
    this.watching = true;
  }

  async stopWatching(): Promise<void> {
    this.watching = false;
  }

  async drainChanges(): Promise<RowChange[]> {
    return this.buffer.drain().map((change) => ({
      ...change,
      source: change.source ?? this.sourceId,
    }));
  }

  async observeRecord(
    table: string,
    rowId: string,
    listener: (change: RowChange) => void,
  ): Promise<() => void> {
    return this.buffer.observe(table, rowId, listener);
  }

  async close(): Promise<void> {
    await this.stopWatching();
  }
}
