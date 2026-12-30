import { AsyncLocalStorage } from "node:async_hooks";
import type pg from "pg";
import { PostgresAdapter } from "./adapters/postgres.js";
import type { DatabaseAdapter } from "./adapters/types.js";
import {
  credentialsMatch,
  type DatabaseCredentials,
} from "./credentials.js";
import { PostgresMemoryLog } from "./durable-store.js";
import {
  predictNextFact,
  type FactPrediction,
} from "./fact-usage.js";
import { MemoryStore, type FactInput } from "./memory-store.js";
import type { MemoryLimits } from "./memory-limits.js";
import { qualifyRecord } from "./record-ref.js";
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
  LastLiveRead,
  LiveRead,
  Memory,
  MemoryFact,
  MemoryScope,
  ObservedRecord,
  OperatorView,
  QualifiedRecordRef,
  RecordPatch,
  RecordRef,
  Retirement,
  RetirementExplanation,
  RetirementNotice,
  RowChange,
  SubscriptionRow,
  WriteReceipt,
} from "./types.js";

export type RowtruthSource = {
  id: string;
  adapter: DatabaseAdapter;
};

export type RowtruthOptions = {
  adapter?: DatabaseAdapter;
  adapters?: DatabaseAdapter[];
  sources?: RowtruthSource[];
  pool?: pg.Pool;
  connectionString?: string;
  listenConnectionString?: string;
  store?: MemoryStore;
  /** Durable memory log in a Postgres database the customer already runs. */
  memoryLog?: PostgresMemoryLog;
  memoryPool?: pg.Pool;
  scope?: MemoryScope;
  onRetirement?: (notice: RetirementNotice) => void | Promise<void>;
  retirementWebhookUrl?: string;
  /**
   * When true, agent operations fail unless the caller presents the same
   * database user and password the app already uses. Not a login product.
   */
  requireDatabaseCredentials?: boolean;
  databaseCredentials?: DatabaseCredentials;
  /** Caps for facts, retirements, and last reads kept in process memory. */
  memoryLimits?: Partial<MemoryLimits>;
};

const credentialAccess = new AsyncLocalStorage<DatabaseCredentials>();

/**
 * Watches declared source records, retires dependent memories when those
 * records change, and reads the live record before the agent answers.
 * One instance can watch several sources. A change retires only facts tied
 * to that source row. Source rows stay in their home database.
 */
export class Rowtruth {
  readonly store: MemoryStore;
  readonly adapter: DatabaseAdapter;
  readonly sources: Map<string, DatabaseAdapter>;
  private readonly defaultSource: string;
  private readonly memoryLog: PostgresMemoryLog | null;
  private readonly onRetirement?: (
    notice: RetirementNotice,
  ) => void | Promise<void>;
  private readonly retirementWebhookUrl?: string;
  private drainChain: Promise<void> = Promise.resolve();
  private persistChain: Promise<void> = Promise.resolve();
  private watching = false;
  private loaded = false;
  private readonly requireDatabaseCredentials: boolean;
  private readonly databaseCredentials?: DatabaseCredentials;
  private lastPrediction: FactPrediction | null = null;

  constructor(options: RowtruthOptions) {
    this.sources = resolveSources(options);
    const first = [...this.sources.values()][0];
    if (!first) {
      throw new Error("Rowtruth needs at least one source adapter");
    }
    this.adapter = first;
    this.defaultSource = [...this.sources.keys()][0] ?? first.sourceId;
    this.store =
      options.store ??
      new MemoryStore({
        defaultSource: this.defaultSource,
        scope: options.scope,
        limits: options.memoryLimits,
      });
    this.store.defaultSource = this.defaultSource;
    if (options.memoryLimits) {
      this.store.limits = this.store.limits;
    }
    if (options.scope) {
      this.store.setScope(options.scope);
    }
    this.requireDatabaseCredentials = options.requireDatabaseCredentials === true;
    this.databaseCredentials = options.databaseCredentials;
    if (this.requireDatabaseCredentials && !this.databaseCredentials?.user) {
      throw new Error(
        "requireDatabaseCredentials needs databaseCredentials with the database user and password",
      );
    }
    this.memoryLog =
      options.memoryLog ??
      (options.memoryPool ? new PostgresMemoryLog(options.memoryPool) : null);
    this.onRetirement = options.onRetirement;
    this.retirementWebhookUrl = options.retirementWebhookUrl?.trim() || undefined;
  }

  setScope(scope: MemoryScope): void {
    this.store.setScope(scope);
  }

  async migrate(): Promise<void> {
    for (const adapter of this.sources.values()) {
      await adapter.migrate();
      await adapter.declareTable("subscriptions");
    }
    if (this.memoryLog) {
      await this.memoryLog.migrate();
      await this.memoryLog.loadWorkingSet(this.store);
      this.loaded = true;
    }
  }

  /**
   * Run agent operations with the database credentials. Required when
   * requireDatabaseCredentials is on.
   */
  async withCredentials<T>(
    credentials: DatabaseCredentials,
    fn: () => Promise<T> | T,
  ): Promise<T> {
    this.assertCredentialMatch(credentials);
    return credentialAccess.run(credentials, fn);
  }

  workingSetSize() {
    return this.store.workingSetSize();
  }

  /** Last preload guess, if any. Preload is a hint, not an answer. */
  predictedFact(): FactPrediction | null {
    return this.lastPrediction
      ? {
          ...this.lastPrediction,
          lastUsedAt: new Date(this.lastPrediction.lastUsedAt),
        }
      : null;
  }

  /**
   * Guess which fact will be used next and load it into RAM.
   * Live-reads the linked rows so the working set is warm. Does not answer.
   * The next lookup or freshness check still live-reads before returning.
   */
  async preloadPredictedFact(
    excludeFactIds: Iterable<string> = [],
  ): Promise<FactPrediction | null> {
    this.assertAccess();
    const prediction = predictNextFact(
      this.store.scopedFacts(),
      (id) => this.store.usageOf(id),
      new Set(excludeFactIds),
    );
    if (!prediction) {
      this.lastPrediction = null;
      return null;
    }
    if (this.memoryLog) {
      await this.memoryLog.hydrateFact(this.store, prediction.factId);
    }
    const fact = this.store.getFact(prediction.factId);
    if (fact) {
      for (const link of fact.links) {
        await this.liveRead(link.table, link.rowId, link.source);
      }
    }
    this.lastPrediction = prediction;
    this.store.evict();
    return prediction;
  }

  async declareTable(table: string, source?: string): Promise<void> {
    const adapter = this.requireAdapter(source);
    await adapter.declareTable(table);
  }

  remember(text: string, links: Array<RecordRef>): Memory {
    const memory = this.store.remember(
      text,
      links.map((link) => this.qualify(link)),
    );
    void this.persist();
    return memory;
  }

  rememberFacts(facts: FactInput[]): Memory {
    const memory = this.store.rememberFacts(
      facts.map((fact) => ({
        ...fact,
        links: fact.links.map((link) => this.qualify(link)),
      })),
    );
    void this.persist();
    return memory;
  }

  declareLink(memoryId: string, table: string, rowId: string, source?: string) {
    const link = this.store.declareLink(
      memoryId,
      table,
      rowId,
      undefined,
      source ?? this.defaultSource,
    );
    void this.persist();
    return link;
  }

  retirements(): Retirement[] {
    return [...this.store.scopedRetirements()];
  }

  async startWatching(): Promise<void> {
    if (this.watching) {
      return;
    }
    for (const adapter of this.sources.values()) {
      await adapter.startWatching(() => this.catchUp());
    }
    this.watching = true;
    await this.catchUp();
  }

  async stopWatching(): Promise<void> {
    this.watching = false;
    for (const adapter of this.sources.values()) {
      await adapter.stopWatching();
    }
    await this.drainChain;
  }

  /** Optional Realtime or webhook wake-up. Live-read remains the backstop. */
  async wakeUp(): Promise<Retirement[]> {
    return this.catchUp();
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

  async liveRead(
    table: string,
    rowId: string,
    source?: string,
  ): Promise<LiveRead> {
    const adapter = this.requireAdapter(source);
    this.requireDeclared(adapter, table);
    const row = await adapter.readRecord(table, rowId);
    const read: LiveRead = {
      source: adapter.sourceId,
      table,
      rowId,
      row,
      readAt: new Date(),
      feedCanLag: adapter.feedCanLag,
    };
    this.store.recordLiveRead({ ...read, live: row });
    return read;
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
   * A change to one source row retires only the facts tied to that row.
   */
  async saveFacts(
    facts: Array<{ text: string; records: RecordRef | RecordRef[] }>,
  ): Promise<Memory> {
    this.assertAccess();
    await this.catchUp();
    const inputs: FactInput[] = [];
    for (const fact of facts) {
      const links = this.normalizeRecords(fact.records);
      const observed = await this.observeRecords(links);
      inputs.push({ text: fact.text, links, observed });
    }
    const memory = this.store.rememberFacts(inputs);
    await this.persist();
    return memory;
  }

  /**
   * Look up live facts for one or more records. Retired facts stay visible
   * with the reason they were retired. Always includes the live row.
   */
  async lookupFacts(records: RecordRef | RecordRef[]): Promise<FactLookup> {
    this.assertAccess();
    const freshness = await this.checkFreshness(records, { preload: false });
    const lookup: FactLookup = {
      records: freshness.records.map((record) => ({
        source: record.source,
        table: record.table,
        rowId: record.rowId,
        row: record.live,
        readAt: record.readAt,
        feedCanLag: record.feedCanLag,
      })),
      liveFacts: freshness.liveFacts,
      retiredFacts: freshness.retiredFacts,
      readAt: freshness.records[0]?.readAt ?? new Date(),
    };
    await this.preloadPredictedFact([
      ...lookup.liveFacts.map((fact) => fact.id),
      ...lookup.retiredFacts.map((fact) => fact.id),
    ]);
    return lookup;
  }

  /** Why an old fact or memory was retired. */
  async explainRetirement(id: string): Promise<RetirementExplanation> {
    this.assertAccess();
    if (this.memoryLog) {
      await this.memoryLog.hydrateFact(this.store, id);
    }
    const fact = this.store.getFact(id);
    if (fact) {
      this.store.touchFact(fact.id);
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
    this.store.touchFact(retiredFact.id);
    return explainFact(retiredFact, this.store.retirements);
  }

  /**
   * Before answering: did the linked row change? Returns the live value and
   * any retirement reason. Live read is the backstop if the change feed lags.
   */
  async checkFreshness(
    records: RecordRef | RecordRef[],
    options: { preload?: boolean } = {},
  ): Promise<FreshnessCheck> {
    this.assertAccess();
    await this.catchUp();
    const refs = this.normalizeRecords(records);
    if (this.memoryLog) {
      for (const ref of refs) {
        await this.memoryLog.hydrateLinked(
          this.store,
          ref.table,
          ref.rowId,
          ref.source,
        );
      }
    }
    const checked: FreshnessRecord[] = [];
    const liveFacts: MemoryFact[] = [];
    const retiredFacts: MemoryFact[] = [];
    const seenFacts = new Set<string>();

    for (const ref of refs) {
      const live = await this.liveRead(ref.table, ref.rowId, ref.source);
      await this.retireStaleFacts(
        ref.source,
        ref.table,
        ref.rowId,
        live.row,
        live.readAt,
      );

      const linked = this.store.factsLinkedTo(ref.table, ref.rowId, ref.source);
      const retirementReasons = [
        ...new Set(
          linked
            .filter((fact) => fact.status === "retired" && fact.retireReason)
            .map((fact) => fact.retireReason as string),
        ),
      ];
      const observedChanged = linked.some((fact) => {
        const observed = fact.observed.find(
          (entry) =>
            entry.source === ref.source &&
            entry.table === ref.table &&
            entry.rowId === ref.rowId,
        );
        return observed ? observedDiffers(observed, live.row) : false;
      });

      checked.push({
        source: ref.source,
        table: ref.table,
        rowId: ref.rowId,
        changed: observedChanged || retirementReasons.length > 0,
        live: live.row,
        readAt: live.readAt,
        feedCanLag: live.feedCanLag,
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

    this.store.touchFacts([
      ...liveFacts.map((fact) => fact.id),
      ...retiredFacts.map((fact) => fact.id),
    ]);
    await this.persist();
    const result: FreshnessCheck = {
      changed: checked.some((record) => record.changed),
      records: checked,
      liveFacts,
      retiredFacts,
    };
    if (options.preload !== false) {
      await this.preloadPredictedFact([
        ...liveFacts.map((fact) => fact.id),
        ...retiredFacts.map((fact) => fact.id),
      ]);
    }
    return result;
  }

  /**
   * Update a row through the library and return the live value plus the
   * memories retired by that write.
   */
  async writeRecord(
    table: string,
    rowId: string,
    patch: RecordPatch,
    source?: string,
  ): Promise<WriteReceipt> {
    this.assertAccess();
    const adapter = this.requireAdapter(source);
    this.requireDeclared(adapter, table);
    const before = await adapter.readRecord(table, rowId);
    if (!before) {
      throw new Error(`No ${table} row ${rowId} on source ${adapter.sourceId}`);
    }
    const alreadyRetired = new Set(
      this.store
        .factsLinkedTo(table, rowId, adapter.sourceId)
        .filter((fact) => fact.status === "retired")
        .map((fact) => fact.id),
    );

    await adapter.updateRecord(table, rowId, patch);
    const live = await this.liveRead(table, rowId, adapter.sourceId);
    if (!live.row) {
      throw new Error(`No ${table} row ${rowId} after write`);
    }

    await this.catchUp();
    await this.retireStaleFacts(
      adapter.sourceId,
      table,
      rowId,
      live.row,
      live.readAt,
      before,
    );
    const retiredMemories = this.store.retirements.filter(
      (retirement) =>
        retirement.source === adapter.sourceId &&
        retirement.table === table &&
        retirement.rowId === rowId &&
        retirement.factId != null &&
        !alreadyRetired.has(retirement.factId),
    );

    await this.persist();
    return {
      source: adapter.sourceId,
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
    options: { catchUp?: boolean; source?: string } = {},
  ): Promise<AgentContext> {
    this.assertAccess();
    if (options.catchUp !== false) {
      await this.catchUp();
    }

    const adapter = this.requireAdapter(options.source);
    const liveRow = await adapter.readSubscriptionByCustomer(customerId);
    const live: LiveRead = {
      source: adapter.sourceId,
      table: "subscriptions",
      rowId: liveRow ? String(liveRow.id) : "",
      row: liveRow,
      readAt: new Date(),
      feedCanLag: adapter.feedCanLag,
    };
    this.store.recordLiveRead({ ...live, live: liveRow });

    if (liveRow) {
      await this.retireStaleFacts(
        adapter.sourceId,
        "subscriptions",
        String(liveRow.id),
        liveRow,
        live.readAt,
      );
    }

    const linked = liveRow
      ? this.store.memoriesLinkedTo(
          "subscriptions",
          String(liveRow.id),
          adapter.sourceId,
        )
      : [];

    await this.persist();
    return {
      customerId,
      live,
      activeMemories: linked.filter((memory) =>
        liveRow
          ? this.store.hasActiveFact(
              memory.id,
              "subscriptions",
              String(liveRow.id),
              adapter.sourceId,
            )
          : false,
      ),
      retiredMemories: linked.filter((memory) =>
        liveRow
          ? !this.store.hasActiveFact(
              memory.id,
              "subscriptions",
              String(liveRow.id),
              adapter.sourceId,
            )
          : memory.status === "retired",
      ),
    };
  }

  operatorView(): OperatorView {
    this.assertAccess();
    return {
      facts: this.store.scopedFacts(),
      links: this.store.scopedLinks(),
      retirements: this.store.scopedRetirements(),
      lastReads: [...this.store.lastReads],
      sources: [...this.sources.entries()].map(([id, adapter]) => ({
        id,
        kind: adapter.kind,
        changeFeed: adapter.changeFeed,
        feedCanLag: adapter.feedCanLag,
        declaredTables: adapter.declaredTables(),
      })),
    };
  }

  async persist(): Promise<void> {
    if (!this.memoryLog) {
      this.store.evict();
      return;
    }
    this.persistChain = this.persistChain.then(async () => {
      if (!this.loaded) {
        await this.memoryLog?.migrate();
        this.loaded = true;
      }
      await this.memoryLog?.save(this.store);
      this.store.evict();
    });
    await this.persistChain;
  }

  private assertAccess(): void {
    if (!this.requireDatabaseCredentials) {
      return;
    }
    const given = credentialAccess.getStore();
    if (!this.databaseCredentials || !credentialsMatch(this.databaseCredentials, given)) {
      throw new Error("Database credentials required.");
    }
  }

  private assertCredentialMatch(credentials: DatabaseCredentials): void {
    if (!this.requireDatabaseCredentials) {
      return;
    }
    if (
      !this.databaseCredentials ||
      !credentialsMatch(this.databaseCredentials, credentials)
    ) {
      throw new Error("Database credentials required.");
    }
  }

  private async drainOnce(): Promise<Retirement[]> {
    const recorded: Retirement[] = [];
    for (const [sourceId, adapter] of this.sources) {
      const pending = await adapter.drainChanges();
      for (const change of pending) {
        recorded.push(
          ...(await this.applyChange({
            ...change,
            source: change.source ?? sourceId,
          })),
        );
      }
    }
    if (recorded.length > 0) {
      await this.persist();
    }
    return recorded;
  }

  private async applyChange(change: RowChange): Promise<Retirement[]> {
    const source = change.source ?? this.defaultSource;
    const reason = retirementReason(change);
    const retired = this.store.retireLinked(
      change.tableName,
      change.rowId,
      reason,
      change.id,
      source,
    );
    await this.emitRetirements(retired);
    return retired;
  }

  private async observeRecords(
    links: QualifiedRecordRef[],
  ): Promise<ObservedRecord[]> {
    const observed: ObservedRecord[] = [];
    for (const link of links) {
      const live = await this.liveRead(link.table, link.rowId, link.source);
      observed.push({
        source: link.source,
        table: link.table,
        rowId: link.rowId,
        plan: live.row?.plan ?? null,
        status: live.row?.status ?? null,
        customerId: live.row?.customerId ?? null,
        fields: live.row?.fields ?? snapshotFields(live.row),
        readAt: live.readAt,
      });
    }
    return observed;
  }

  /**
   * If a fact was saved against a snapshot, or a write just changed the row,
   * retire facts whose observed or previous value no longer matches the live row.
   */
  private async retireStaleFacts(
    source: string,
    table: string,
    rowId: string,
    live: SubscriptionRow | null,
    readAt: Date,
    previous?: SubscriptionRow | null,
  ): Promise<Retirement[]> {
    const linked = this.store.factsLinkedTo(table, rowId, source);
    const stale = linked.filter((fact) => {
      if (fact.status !== "active") {
        return false;
      }
      const observed = fact.observed.find(
        (entry) =>
          entry.source === source &&
          entry.table === table &&
          entry.rowId === rowId,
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
          (entry) =>
            entry.source === source &&
            entry.table === table &&
            entry.rowId === rowId,
        ),
        rowId,
      );
    const reason = liveChangeReason(table, rowId, before, live, readAt);
    const retired = this.store.retireLinked(table, rowId, reason, undefined, source);
    await this.emitRetirements(retired);
    return retired;
  }

  private async emitRetirements(retirements: Retirement[]): Promise<void> {
    for (const retirement of retirements) {
      if (!retirement.factId) {
        continue;
      }
      const notice: RetirementNotice = {
        factId: retirement.factId,
        source: retirement.source,
        table: retirement.table,
        rowId: retirement.rowId,
        reason: retirement.reason,
        retiredAt: retirement.retiredAt,
      };
      if (this.onRetirement) {
        await this.onRetirement(notice);
      }
      if (this.retirementWebhookUrl) {
        await postRetirementNotice(this.retirementWebhookUrl, notice);
      }
    }
  }

  private qualify(record: RecordRef): QualifiedRecordRef {
    return qualifyRecord(record, this.defaultSource);
  }

  private normalizeRecords(
    records: RecordRef | RecordRef[],
  ): QualifiedRecordRef[] {
    const list = Array.isArray(records) ? records : [records];
    if (list.length === 0) {
      throw new Error("At least one record is required");
    }
    return list.map((record) => this.qualify(record));
  }

  private requireAdapter(source?: string): DatabaseAdapter {
    const id = source?.trim() || this.defaultSource;
    const adapter = this.sources.get(id);
    if (!adapter) {
      throw new Error(`Unknown source ${id}`);
    }
    return adapter;
  }

  private requireDeclared(adapter: DatabaseAdapter, table: string): void {
    if (!adapter.declaredTables().includes(table)) {
      throw new Error(
        `Table ${table} is not declared on source ${adapter.sourceId}. Declare it before saving a link.`,
      );
    }
  }
}

function resolveSources(options: RowtruthOptions): Map<string, DatabaseAdapter> {
  const sources = new Map<string, DatabaseAdapter>();
  if (options.sources) {
    for (const source of options.sources) {
      sources.set(source.id, source.adapter);
    }
  }
  if (options.adapters) {
    for (const adapter of options.adapters) {
      sources.set(adapter.sourceId, adapter);
    }
  }
  if (options.adapter) {
    sources.set(options.adapter.sourceId, options.adapter);
  }
  if (sources.size === 0 && options.pool && options.connectionString) {
    const adapter = new PostgresAdapter({
      pool: options.pool,
      connectionString: options.connectionString,
      listenConnectionString: options.listenConnectionString,
    });
    sources.set(adapter.sourceId, adapter);
  }
  if (sources.size === 0) {
    throw new Error(
      "Rowtruth needs an adapter, sources, or a Postgres pool and connectionString",
    );
  }
  return sources;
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
    source: retirement?.source ?? link?.source ?? null,
    table: retirement?.table ?? link?.table ?? null,
    rowId: retirement?.rowId ?? link?.rowId ?? null,
  };
}

function snapshotAsRow(
  observed: ObservedRecord | undefined,
  rowId: string,
): SubscriptionRow | null {
  if (!observed) {
    return null;
  }
  if (observed.plan == null && !observed.fields) {
    return null;
  }
  return {
    id: rowId,
    customerId: observed.customerId ?? "",
    plan: observed.plan ?? "",
    status: observed.status ?? "active",
    updatedAt: observed.readAt,
    fields: observed.fields ?? undefined,
  };
}

function snapshotFields(
  row: SubscriptionRow | null,
): Record<string, unknown> | null {
  if (!row) {
    return null;
  }
  return {
    plan: row.plan,
    status: row.status,
    customer_id: row.customerId,
    ...(row.fields ?? {}),
  };
}

async function postRetirementNotice(
  url: string,
  notice: RetirementNotice,
): Promise<void> {
  try {
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        factId: notice.factId,
        row: {
          source: notice.source,
          table: notice.table,
          rowId: notice.rowId,
        },
        reason: notice.reason,
        time: notice.retiredAt.toISOString(),
      }),
    });
  } catch {
    // A missed notice does not undo the retirement. The live read still wins.
  }
}

export type { LastLiveRead };
