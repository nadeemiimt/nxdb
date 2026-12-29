import { ChangeBuffer } from "../src/adapters/change-buffer.js";
import type { DatabaseAdapter } from "../src/adapters/types.js";
import type { RecordPatch, RowChange, SubscriptionRow } from "../src/types.js";
import { snapshotRow } from "../src/adapters/mapping.js";

/** In-memory adapter for agent-tool tests that do not need a real database. */
export class FakeAdapter implements DatabaseAdapter {
  readonly kind = "postgres" as const;
  readonly changeFeed = "postgres-notify" as const;

  private readonly rows = new Map<string, SubscriptionRow>();
  private readonly byCustomer = new Map<string, string>();
  private readonly buffer = new ChangeBuffer();
  private nextId = 1;
  private watching = false;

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
      tableName: "subscriptions",
      rowId: id,
      op: "INSERT",
      oldRow: null,
      newRow: snapshotRow(row),
      changedAt: row.updatedAt,
    });
    return { ...row };
  }

  async readRecord(
    table: string,
    rowId: string,
  ): Promise<SubscriptionRow | null> {
    if (table !== "subscriptions") {
      throw new Error(`Fake adapter reads subscriptions, not ${table}`);
    }
    const row = this.rows.get(rowId);
    return row ? { ...row } : null;
  }

  async updateRecord(
    table: string,
    rowId: string,
    patch: RecordPatch,
  ): Promise<SubscriptionRow> {
    if (table !== "subscriptions") {
      throw new Error(`Fake adapter writes subscriptions, not ${table}`);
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

  async startWatching(_onHint: () => void): Promise<void> {
    this.watching = true;
  }

  async stopWatching(): Promise<void> {
    this.watching = false;
  }

  async drainChanges(): Promise<RowChange[]> {
    return this.buffer.drain();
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
