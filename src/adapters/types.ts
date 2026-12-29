import type { RecordPatch, RowChange, SubscriptionRow } from "../types.js";

export type AdapterKind = "postgres" | "mongodb" | "sqlserver" | "cassandra";

/**
 * How this adapter learns that a source record changed.
 * These are not interchangeable: Cassandra does not emit Postgres-style NOTIFY.
 */
export type ChangeFeedKind =
  | "postgres-notify"
  | "mongodb-change-stream"
  | "mongodb-poll"
  | "sqlserver-change-tracking"
  | "cassandra-change-log+poll";

export type ChangeListener = (change: RowChange) => void;

/**
 * Small database adapter: observe record changes, and read the live record.
 * Rowtruth sits above this interface so Postgres is one implementation.
 */
export interface DatabaseAdapter {
  readonly kind: AdapterKind;
  readonly changeFeed: ChangeFeedKind;

  ping(): Promise<boolean>;
  migrate(): Promise<void>;

  /** Read the live record by table/collection and row id. */
  readRecord(table: string, rowId: string): Promise<SubscriptionRow | null>;

  /**
   * Update a live record through the adapter. Rowtruth uses this for writes
   * that return a receipt. Change detection still depends on the adapter feed.
   */
  updateRecord(
    table: string,
    rowId: string,
    patch: RecordPatch,
  ): Promise<SubscriptionRow>;

  /** Lookup used by the existing customer demo and support agent. */
  readSubscriptionByCustomer(
    customerId: string,
  ): Promise<SubscriptionRow | null>;

  /**
   * Start observing changes. `onHint` is a wake-up: a notification, a stream
   * event, or a poll tick. Callers still drain and then re-read the live row.
   */
  startWatching(onHint: () => void): Promise<void>;
  stopWatching(): Promise<void>;

  /** Take newly observed changes since the last drain. */
  drainChanges(): Promise<RowChange[]>;

  /**
   * Observe changes for one record. Returns a function that stops this listener.
   * Table-level watching still runs; this only filters delivery.
   */
  observeRecord(
    table: string,
    rowId: string,
    listener: ChangeListener,
  ): Promise<() => void>;

  close(): Promise<void>;
}
