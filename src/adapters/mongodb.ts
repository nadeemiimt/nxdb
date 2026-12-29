import {
  MongoClient,
  type ChangeStream,
  type ChangeStreamDocument,
  type Collection,
  type Db,
  type Document,
} from "mongodb";
import type { RecordPatch, RowChange, SubscriptionRow } from "../types.js";
import { ChangeBuffer, startInterval } from "./change-buffer.js";
import {
  mapSubscriptionFields,
  rowsEqual,
  sleep,
  snapshotRow,
} from "./mapping.js";
import type {
  ChangeFeedKind,
  ChangeListener,
  DatabaseAdapter,
} from "./types.js";

export const DEFAULT_MONGO_URL = "mongodb://127.0.0.1:27017/?replicaSet=rs0";
export const DEFAULT_MONGO_STANDALONE_URL = "mongodb://127.0.0.1:27018";

export type MongoAdapterOptions = {
  url?: string;
  dbName?: string;
  pollIntervalMs?: number;
  /** Force the standalone poll fallback even if a replica set is present. */
  forcePoll?: boolean;
};

type SubscriptionDoc = {
  id: string;
  customer_id: string;
  plan: string;
  status: string;
  updated_at: Date;
};

/**
 * MongoDB adapter.
 * Change streams need a replica set. On a standalone mongod the adapter polls
 * the live collection and documents that limitation.
 */
export class MongoAdapter implements DatabaseAdapter {
  readonly kind = "mongodb" as const;
  changeFeed: ChangeFeedKind = "mongodb-change-stream";

  private readonly url: string;
  private readonly dbName: string;
  private readonly pollIntervalMs: number;
  private readonly forcePoll: boolean;
  private client: MongoClient | null = null;
  private db: Db | null = null;
  private stream: ChangeStream | null = null;
  private stopPoll: (() => void) | null = null;
  private watching = false;
  private onHint: (() => void) | null = null;
  private readonly buffer = new ChangeBuffer();
  private readonly snapshots = new Map<string, Record<string, unknown>>();

  constructor(options: MongoAdapterOptions = {}) {
    this.url = options.url?.trim() || mongoUrl();
    this.dbName = options.dbName?.trim() || mongoDbName();
    this.pollIntervalMs = options.pollIntervalMs ?? 250;
    this.forcePoll = options.forcePoll ?? false;
  }

  async ping(): Promise<boolean> {
    const client = new MongoClient(this.url, {
      serverSelectionTimeoutMS: 1500,
      connectTimeoutMS: 1500,
    });
    try {
      await client.connect();
      await client.db(this.dbName).command({ ping: 1 });
      return true;
    } catch {
      return false;
    } finally {
      await client.close().catch(() => undefined);
    }
  }

  async migrate(): Promise<void> {
    const db = await this.database();
    const subscriptions = db.collection<SubscriptionDoc>("subscriptions");
    await subscriptions.createIndex({ id: 1 }, { unique: true });
    await subscriptions.createIndex({ customer_id: 1 }, { unique: true });
    await db.collection("counters").updateOne(
      { _id: "subscriptions" as never },
      { $setOnInsert: { seq: 0 } },
      { upsert: true },
    );

    if (await this.hasReplicaSet()) {
      try {
        await db.command({
          collMod: "subscriptions",
          changeStreamPreAndPostImages: { enabled: true },
        });
      } catch {
        // Pre-images are optional. Updates can still use updateLookup.
      }
    }
  }

  async readRecord(
    table: string,
    rowId: string,
  ): Promise<SubscriptionRow | null> {
    if (table !== "subscriptions") {
      throw new Error(`MongoDB adapter reads subscriptions, not ${table}`);
    }
    const doc = await (await this.subscriptions()).findOne({ id: rowId });
    return doc ? mapDoc(doc) : null;
  }

  async updateRecord(
    table: string,
    rowId: string,
    patch: RecordPatch,
  ): Promise<SubscriptionRow> {
    if (table !== "subscriptions") {
      throw new Error(`MongoDB adapter writes subscriptions, not ${table}`);
    }
    if (patch.plan == null && patch.status == null) {
      throw new Error("A record update needs a plan or status");
    }
    const $set: Partial<SubscriptionDoc> = { updated_at: new Date() };
    if (patch.plan != null) {
      $set.plan = patch.plan;
    }
    if (patch.status != null) {
      $set.status = patch.status;
    }
    const result = await (await this.subscriptions()).findOneAndUpdate(
      { id: rowId },
      { $set },
      { returnDocument: "after" },
    );
    if (!result) {
      throw new Error(`No subscriptions row ${rowId}`);
    }
    return mapDoc(result);
  }

  async readSubscriptionByCustomer(
    customerId: string,
  ): Promise<SubscriptionRow | null> {
    const doc = await (await this.subscriptions()).findOne({
      customer_id: customerId,
    });
    return doc ? mapDoc(doc) : null;
  }

  async startWatching(onHint: () => void): Promise<void> {
    if (this.watching) {
      return;
    }
    this.onHint = onHint;
    const useStream = !this.forcePoll && (await this.hasReplicaSet());
    if (useStream) {
      this.changeFeed = "mongodb-change-stream";
      await this.startChangeStream();
    } else {
      this.changeFeed = "mongodb-poll";
      await this.captureSnapshots();
      this.stopPoll = startInterval(this.pollIntervalMs, async () => {
        const found = await this.pollCollection();
        if (found) {
          this.onHint?.();
        }
      });
    }
    this.watching = true;
  }

  async stopWatching(): Promise<void> {
    this.watching = false;
    this.onHint = null;
    if (this.stopPoll) {
      this.stopPoll();
      this.stopPoll = null;
    }
    if (this.stream) {
      await this.stream.close();
      this.stream = null;
    }
  }

  async drainChanges(): Promise<RowChange[]> {
    if (this.changeFeed === "mongodb-poll") {
      await this.pollCollection();
    } else if (this.watching) {
      // Change streams are async. Give a just-written event a brief window.
      await sleep(50);
    }
    return this.buffer.drain();
  }

  async observeRecord(
    table: string,
    rowId: string,
    listener: ChangeListener,
  ): Promise<() => void> {
    return this.buffer.observe(table, rowId, listener);
  }

  async close(): Promise<void> {
    await this.stopWatching();
    if (this.client) {
      await this.client.close();
      this.client = null;
      this.db = null;
    }
  }

  async reset(): Promise<void> {
    const db = await this.database();
    await db.collection("subscriptions").deleteMany({});
    await db.collection("counters").updateOne(
      { _id: "subscriptions" as never },
      { $set: { seq: 0 } },
      { upsert: true },
    );
    this.snapshots.clear();
    this.buffer.drain();
  }

  async insertSubscription(
    customerId: string,
    plan: string,
    status = "active",
  ): Promise<SubscriptionRow> {
    const db = await this.database();
    const counter = await db.collection<{ _id: string; seq: number }>("counters").findOneAndUpdate(
      { _id: "subscriptions" },
      { $inc: { seq: 1 } },
      { upsert: true, returnDocument: "after" },
    );
    const id = String(counter?.seq ?? 1);
    const doc: SubscriptionDoc = {
      id,
      customer_id: customerId,
      plan,
      status,
      updated_at: new Date(),
    };
    await (await this.subscriptions()).insertOne(doc);
    return mapDoc(doc);
  }

  async changePlanOutsideConversation(
    customerId: string,
    plan: string,
  ): Promise<SubscriptionRow> {
    const result = await (await this.subscriptions()).findOneAndUpdate(
      { customer_id: customerId },
      { $set: { plan, updated_at: new Date() } },
      { returnDocument: "after" },
    );
    if (!result) {
      throw new Error(`No subscription for customer ${customerId}`);
    }
    return mapDoc(result);
  }

  private async connect(): Promise<MongoClient> {
    if (!this.client) {
      this.client = new MongoClient(this.url);
      await this.client.connect();
    }
    return this.client;
  }

  private async database(): Promise<Db> {
    if (!this.db) {
      const client = await this.connect();
      this.db = client.db(this.dbName);
    }
    return this.db;
  }

  private async subscriptions(): Promise<Collection<SubscriptionDoc>> {
    return (await this.database()).collection<SubscriptionDoc>("subscriptions");
  }

  private async hasReplicaSet(): Promise<boolean> {
    const client = await this.connect();
    const hello = await client.db("admin").command({ hello: 1 });
    return Boolean(hello.setName);
  }

  private async startChangeStream(): Promise<void> {
    const collection = await this.subscriptions();
    this.stream = collection.watch([], {
      fullDocument: "updateLookup",
      fullDocumentBeforeChange: "whenAvailable",
    });
    void this.consumeStream(this.stream);
  }

  private async consumeStream(stream: ChangeStream): Promise<void> {
    try {
      for await (const event of stream) {
        this.enqueueStreamEvent(event as ChangeStreamDocument<SubscriptionDoc>);
        this.onHint?.();
      }
    } catch {
      // Stream closes on stopWatching.
    }
  }

  private enqueueStreamEvent(
    event: ChangeStreamDocument<SubscriptionDoc>,
  ): void {
    if (
      event.operationType !== "insert" &&
      event.operationType !== "update" &&
      event.operationType !== "replace" &&
      event.operationType !== "delete"
    ) {
      return;
    }

    const after =
      "fullDocument" in event && event.fullDocument
        ? mapDoc(event.fullDocument)
        : null;
    const before =
      "fullDocumentBeforeChange" in event && event.fullDocumentBeforeChange
        ? mapDoc(event.fullDocumentBeforeChange as SubscriptionDoc)
        : null;
    const rowId =
      after?.id != null
        ? String(after.id)
        : before?.id != null
          ? String(before.id)
          : documentKeyId(event);

    if (!rowId) {
      return;
    }

    if (event.operationType === "insert" && after) {
      this.snapshots.set(rowId, snapshotRow(after));
      this.buffer.push({
        tableName: "subscriptions",
        rowId,
        op: "INSERT",
        oldRow: null,
        newRow: snapshotRow(after),
        changedAt: new Date(),
      });
      return;
    }

    if (event.operationType === "delete") {
      const oldRow = before
        ? snapshotRow(before)
        : (this.snapshots.get(rowId) ?? null);
      this.snapshots.delete(rowId);
      this.buffer.push({
        tableName: "subscriptions",
        rowId,
        op: "DELETE",
        oldRow,
        newRow: null,
        changedAt: new Date(),
      });
      return;
    }

    if (!after) {
      return;
    }
    const oldRow = before
      ? snapshotRow(before)
      : (this.snapshots.get(rowId) ?? null);
    this.snapshots.set(rowId, snapshotRow(after));
    this.buffer.push({
      tableName: "subscriptions",
      rowId,
      op: "UPDATE",
      oldRow,
      newRow: snapshotRow(after),
      changedAt: new Date(),
    });
  }

  private async captureSnapshots(): Promise<void> {
    this.snapshots.clear();
    const docs = await (await this.subscriptions()).find({}).toArray();
    for (const doc of docs) {
      const row = mapDoc(doc);
      this.snapshots.set(String(row.id), snapshotRow(row));
    }
  }

  private async pollCollection(): Promise<boolean> {
    const docs = await (await this.subscriptions()).find({}).toArray();
    const seen = new Set<string>();
    let found = false;

    for (const doc of docs) {
      const row = mapDoc(doc);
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
}

export function mongoUrl(fallback = DEFAULT_MONGO_URL): string {
  return process.env.MONGO_URL?.trim() || fallback;
}

export function mongoDbName(fallback = "rowtruth_test"): string {
  return process.env.MONGO_DB?.trim() || fallback;
}

function mapDoc(doc: SubscriptionDoc | Document): SubscriptionRow {
  return mapSubscriptionFields({
    id: doc.id,
    customerId: doc.customer_id,
    plan: doc.plan,
    status: doc.status,
    updatedAt: doc.updated_at,
  });
}

function documentKeyId(event: ChangeStreamDocument): string | null {
  if (!("documentKey" in event) || event.documentKey == null) {
    return null;
  }
  const key = event.documentKey as { id?: unknown; _id?: unknown };
  if (key.id != null) {
    return String(key.id);
  }
  return null;
}
