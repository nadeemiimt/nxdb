import type pg from "pg";
import { PostgresAdapter } from "./adapters/postgres.js";
import type { DatabaseAdapter } from "./adapters/types.js";
import { MemoryStore, type FactInput } from "./memory-store.js";
import {
  liveChangeReason,
  observedDiffers,
  retirementReason,
  rowsDiffer,
} from "./reason.js";
import type {
  AgentContext,
  FactLookup,
  FreshnessCheck,
  FreshnessRecord,
  LiveRead,
  Memory,
  MemoryFact,
  ObservedRecord,
  RecordPatch,
  RecordRef,
  Retirement,
  RetirementExplanation,
  RowChange,
  SubscriptionRow,
  WriteReceipt,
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

  rememberFacts(facts: FactInput[]): Memory {
    return this.store.rememberFacts(facts);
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
   * Save a fact linked to one or more records. Snapshots the live rows so a
   * later freshness check can tell whether those rows changed.
   */
  async saveFact(
    text: string,
    records: RecordRef | RecordRef[],
  ): Promise<Memory> {
    return this.saveFacts([{ text, records }]);
  }

  /**
   * Save several facts in one memory. Each fact keeps its own row links.
   * A change to one row retires only the facts tied to that row.
   */
  async saveFacts(
    facts: Array<{ text: string; records: RecordRef | RecordRef[] }>,
  ): Promise<Memory> {
    const inputs: FactInput[] = [];
    for (const fact of facts) {
      const links = normalizeRecords(fact.records);
      const observed = await this.observeRecords(links);
      inputs.push({ text: fact.text, links, observed });
    }
    return this.store.rememberFacts(inputs);
  }

  /**
   * Look up live facts for one or more records. Retired facts stay visible
   * with the reason they were retired. Always includes the live row.
   */
  async lookupFacts(records: RecordRef | RecordRef[]): Promise<FactLookup> {
    const freshness = await this.checkFreshness(records);
    return {
      records: freshness.records.map((record) => ({
        table: record.table,
        rowId: record.rowId,
        row: record.live,
        readAt: record.readAt,
      })),
      liveFacts: freshness.liveFacts,
      retiredFacts: freshness.retiredFacts,
      readAt: freshness.records[0]?.readAt ?? new Date(),
    };
  }

  /** Why an old fact or memory was retired. */
  explainRetirement(id: string): RetirementExplanation {
    const fact = this.store.getFact(id);
    if (fact) {
      return explainFact(fact, this.store.retirements);
    }
    const memory = this.store.getMemory(id);
    if (!memory) {
      throw new Error(`Unknown memory or fact ${id}`);
    }
    const retiredFact =
      memory.facts.find((entry) => entry.status === "retired") ?? memory.facts[0];
    if (!retiredFact) {
      throw new Error(`Memory ${id} has no facts`);
    }
    return explainFact(retiredFact, this.store.retirements);
  }

  /**
   * Before answering: did the linked row change? Returns the live value and
   * any retirement reason. Live read is the backstop if the change feed lags.
   */
  async checkFreshness(
    records: RecordRef | RecordRef[],
  ): Promise<FreshnessCheck> {
    await this.catchUp();
    const refs = normalizeRecords(records);
    const checked: FreshnessRecord[] = [];
    const liveFacts: MemoryFact[] = [];
    const retiredFacts: MemoryFact[] = [];
    const seenFacts = new Set<string>();

    for (const ref of refs) {
      const live = await this.liveRead(ref.table, ref.rowId);
      this.retireStaleFacts(ref.table, ref.rowId, live.row, live.readAt);

      const linked = this.store.factsLinkedTo(ref.table, ref.rowId);
      const retirementReasons = [
        ...new Set(
          linked
            .filter((fact) => fact.status === "retired" && fact.retireReason)
            .map((fact) => fact.retireReason as string),
        ),
      ];
      const observedChanged = linked.some((fact) => {
        const observed = fact.observed.find(
          (entry) => entry.table === ref.table && entry.rowId === ref.rowId,
        );
        return observed ? observedDiffers(observed, live.row) : false;
      });

      checked.push({
        table: ref.table,
        rowId: ref.rowId,
        changed: observedChanged || retirementReasons.length > 0,
        live: live.row,
        readAt: live.readAt,
        retirementReasons,
      });

      for (const fact of linked) {
        if (seenFacts.has(fact.id)) {
          continue;
        }
        seenFacts.add(fact.id);
        if (fact.status === "active") {
          liveFacts.push(fact);
        } else {
          retiredFacts.push(fact);
        }
      }
    }

    return {
      changed: checked.some((record) => record.changed),
      records: checked,
      liveFacts,
      retiredFacts,
    };
  }

  /**
   * Update a row through the library and return the live value plus the
   * memories retired by that write.
   */
  async writeRecord(
    table: string,
    rowId: string,
    patch: RecordPatch,
  ): Promise<WriteReceipt> {
    if (table !== "subscriptions") {
      throw new Error(`Rowtruth v1 only writes subscriptions, not ${table}`);
    }
    const before = await this.adapter.readRecord(table, rowId);
    if (!before) {
      throw new Error(`No ${table} row ${rowId}`);
    }
    const alreadyRetired = new Set(
      this.store
        .factsLinkedTo(table, rowId)
        .filter((fact) => fact.status === "retired")
        .map((fact) => fact.id),
    );

    await this.adapter.updateRecord(table, rowId, patch);
    const live = await this.liveRead(table, rowId);
    if (!live.row) {
      throw new Error(`No ${table} row ${rowId} after write`);
    }

    await this.catchUp();
    this.retireStaleFacts(table, rowId, live.row, live.readAt, before);
    const retiredMemories = this.store.retirements.filter(
      (retirement) =>
        retirement.table === table &&
        retirement.rowId === rowId &&
        retirement.factId != null &&
        !alreadyRetired.has(retirement.factId),
    );

    return {
      table,
      rowId,
      row: live.row,
      retiredMemories,
      writtenAt: live.readAt,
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

    if (liveRow) {
      this.retireStaleFacts(
        "subscriptions",
        String(liveRow.id),
        liveRow,
        live.readAt,
      );
    }

    const linked = liveRow
      ? this.store.memoriesLinkedTo("subscriptions", String(liveRow.id))
      : [];

    return {
      customerId,
      live,
      activeMemories: linked.filter((memory) =>
        liveRow
          ? this.store.hasActiveFact(
              memory.id,
              "subscriptions",
              String(liveRow.id),
            )
          : false,
      ),
      retiredMemories: linked.filter((memory) =>
        liveRow
          ? !this.store.hasActiveFact(
              memory.id,
              "subscriptions",
              String(liveRow.id),
            )
          : memory.status === "retired",
      ),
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

  private async observeRecords(links: RecordRef[]): Promise<ObservedRecord[]> {
    const observed: ObservedRecord[] = [];
    for (const link of links) {
      const live = await this.liveRead(link.table, link.rowId);
      observed.push({
        table: link.table,
        rowId: link.rowId,
        plan: live.row?.plan ?? null,
        status: live.row?.status ?? null,
        customerId: live.row?.customerId ?? null,
        readAt: live.readAt,
      });
    }
    return observed;
  }

  /**
   * If a fact was saved against a snapshot, or a write just changed the row,
   * retire facts whose observed or previous value no longer matches the live row.
   */
  private retireStaleFacts(
    table: string,
    rowId: string,
    live: SubscriptionRow | null,
    readAt: Date,
    previous?: SubscriptionRow | null,
  ): Retirement[] {
    const linked = this.store.factsLinkedTo(table, rowId);
    const stale = linked.filter((fact) => {
      if (fact.status !== "active") {
        return false;
      }
      const observed = fact.observed.find(
        (entry) => entry.table === table && entry.rowId === rowId,
      );
      if (observed) {
        return observedDiffers(observed, live);
      }
      if (previous !== undefined) {
        return rowsDiffer(previous, live);
      }
      return false;
    });
    if (stale.length === 0) {
      return [];
    }

    const before =
      previous ??
      snapshotAsRow(
        stale[0]?.observed.find(
          (entry) => entry.table === table && entry.rowId === rowId,
        ),
        rowId,
      );
    const reason = liveChangeReason(table, rowId, before, live, readAt);
    return this.store.retireLinked(table, rowId, reason);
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

function normalizeRecords(records: RecordRef | RecordRef[]): RecordRef[] {
  const list = Array.isArray(records) ? records : [records];
  if (list.length === 0) {
    throw new Error("At least one record is required");
  }
  return list;
}

function explainFact(
  fact: MemoryFact,
  retirements: Retirement[],
): RetirementExplanation {
  const retirement = [...retirements]
    .reverse()
    .find((entry) => entry.factId === fact.id || entry.memoryId === fact.memoryId);
  const link = fact.links[0];
  return {
    memoryId: fact.memoryId,
    factId: fact.id,
    text: fact.text,
    status: fact.status,
    reason: fact.retireReason ?? retirement?.reason ?? null,
    retiredAt: fact.retiredAt ?? retirement?.retiredAt ?? null,
    table: retirement?.table ?? link?.table ?? null,
    rowId: retirement?.rowId ?? link?.rowId ?? null,
  };
}

function snapshotAsRow(
  observed: ObservedRecord | undefined,
  rowId: string,
): SubscriptionRow | null {
  if (!observed || observed.plan == null || observed.customerId == null) {
    return null;
  }
  return {
    id: rowId,
    customerId: observed.customerId,
    plan: observed.plan,
    status: observed.status ?? "active",
    updatedAt: observed.readAt,
  };
}
