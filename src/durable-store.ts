import type pg from "pg";
import { applyMemoryMigrations } from "./migrate-memory.js";
import type { MemoryStore, MemoryStoreState } from "./memory-store.js";
import type {
  LastLiveRead,
  Memory,
  MemoryFact,
  ObservedRecord,
  QualifiedRecordRef,
  Retirement,
  RowLink,
  SubscriptionRow,
} from "./types.js";

/**
 * Durable memory log in a Postgres database the customer already runs.
 * Stores facts, declared links, retirements, and last live-read metadata.
 * Does not copy source rows as a second system of record.
 */
export class PostgresMemoryLog {
  readonly logId: string;

  constructor(
    private readonly pool: pg.Pool,
    logId = "default",
  ) {
    this.logId = logId.trim() || "default";
  }

  async migrate(): Promise<void> {
    await applyMemoryMigrations(this.pool);
  }

  async load(store: MemoryStore): Promise<void> {
    store.restore(await this.readState());
  }

  /**
   * Load only the working set into RAM. Older facts stay in Postgres until a
   * lookup hydrates them. Live reads still go to the source database.
   */
  async loadWorkingSet(store: MemoryStore): Promise<void> {
    store.restore(await this.readWorkingSet(store.limits));
    store.evict();
  }

  async hydrateFact(store: MemoryStore, id: string): Promise<void> {
    const byFact = await this.pool.query(
      `SELECT id FROM rowtruth_facts WHERE log_id = $1 AND id = $2`,
      [this.logId, id],
    );
    const memoryId = byFact.rowCount
      ? id
      : (
          await this.pool.query(
            `SELECT id FROM rowtruth_memories WHERE log_id = $1 AND id = $2`,
            [this.logId, id],
          )
        ).rows[0]?.id;
    if (!memoryId && !byFact.rowCount) {
      return;
    }
    const factIds = byFact.rowCount
      ? [id]
      : (
          await this.pool.query(
            `SELECT id FROM rowtruth_facts WHERE log_id = $1 AND memory_id = $2`,
            [this.logId, id],
          )
        ).rows.map((row) => String(row.id));
    if (factIds.length === 0) {
      return;
    }
    store.merge(await this.readFacts(factIds));
  }

  async hydrateLinked(
    store: MemoryStore,
    table: string,
    rowId: string,
    source?: string,
  ): Promise<void> {
    const result = source
      ? await this.pool.query(
          `SELECT fact_id FROM rowtruth_links
           WHERE log_id = $1 AND table_name = $2 AND row_id = $3 AND source = $4`,
          [this.logId, table, rowId, source],
        )
      : await this.pool.query(
          `SELECT fact_id FROM rowtruth_links
           WHERE log_id = $1 AND table_name = $2 AND row_id = $3`,
          [this.logId, table, rowId],
        );
    const factIds = result.rows.map((row) => String(row.fact_id));
    if (factIds.length === 0) {
      return;
    }
    store.merge(await this.readFacts(factIds));
  }

  async save(store: MemoryStore): Promise<void> {
    const state = store.snapshot();
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      for (const memory of state.memories) {
        await client.query(
          `INSERT INTO rowtruth_memories
             (id, text, status, created_at, retired_at, retire_reason, tenant_id, user_id, log_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (id) DO UPDATE SET
             text = EXCLUDED.text,
             status = EXCLUDED.status,
             retired_at = EXCLUDED.retired_at,
             retire_reason = EXCLUDED.retire_reason,
             tenant_id = EXCLUDED.tenant_id,
             user_id = EXCLUDED.user_id,
             log_id = EXCLUDED.log_id`,
          [
            memory.id,
            memory.text,
            memory.status,
            memory.createdAt,
            memory.retiredAt ?? null,
            memory.retireReason ?? null,
            memory.tenantId ?? null,
            memory.userId ?? null,
            this.logId,
          ],
        );
      }
      for (const fact of state.facts) {
        await client.query(
          `INSERT INTO rowtruth_facts
             (id, memory_id, text, status, created_at, retired_at, retire_reason,
              observed, tenant_id, user_id, log_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11)
           ON CONFLICT (id) DO UPDATE SET
             memory_id = EXCLUDED.memory_id,
             text = EXCLUDED.text,
             status = EXCLUDED.status,
             retired_at = EXCLUDED.retired_at,
             retire_reason = EXCLUDED.retire_reason,
             observed = EXCLUDED.observed,
             tenant_id = EXCLUDED.tenant_id,
             user_id = EXCLUDED.user_id,
             log_id = EXCLUDED.log_id`,
          [
            fact.id,
            fact.memoryId,
            fact.text,
            fact.status,
            fact.createdAt,
            fact.retiredAt ?? null,
            fact.retireReason ?? null,
            JSON.stringify(fact.observed),
            fact.tenantId ?? null,
            fact.userId ?? null,
            this.logId,
          ],
        );
      }
      for (const link of state.links) {
        await client.query(
          `INSERT INTO rowtruth_links
             (memory_id, fact_id, source, table_name, row_id, log_id)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (fact_id, source, table_name, row_id) DO UPDATE SET
             memory_id = EXCLUDED.memory_id,
             log_id = EXCLUDED.log_id`,
          [link.memoryId, link.factId, link.source, link.table, link.rowId, this.logId],
        );
      }
      for (const retirement of state.retirements) {
        const existing = await client.query(
          `SELECT 1 FROM rowtruth_retirements
           WHERE log_id = $1 AND memory_id = $2 AND fact_id IS NOT DISTINCT FROM $3
             AND reason = $4 AND retired_at = $5`,
          [
            this.logId,
            retirement.memoryId,
            retirement.factId ?? null,
            retirement.reason,
            retirement.retiredAt,
          ],
        );
        if (existing.rowCount) {
          continue;
        }
        await client.query(
          `INSERT INTO rowtruth_retirements
             (memory_id, fact_id, memory_text, source, table_name, row_id,
              reason, retired_at, change_id, log_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            retirement.memoryId,
            retirement.factId ?? null,
            retirement.memoryText,
            retirement.source,
            retirement.table,
            retirement.rowId,
            retirement.reason,
            retirement.retiredAt,
            retirement.changeId ?? null,
            this.logId,
          ],
        );
      }
      for (const read of state.lastReads) {
        await client.query(
          `INSERT INTO rowtruth_last_reads
             (source, table_name, row_id, read_at, feed_can_lag, live, log_id)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
           ON CONFLICT (log_id, source, table_name, row_id) DO UPDATE SET
             read_at = EXCLUDED.read_at,
             feed_can_lag = EXCLUDED.feed_can_lag,
             live = EXCLUDED.live`,
          [
            read.source,
            read.table,
            read.rowId,
            read.readAt,
            read.feedCanLag,
            read.live ? JSON.stringify(read.live) : null,
            this.logId,
          ],
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  private async readWorkingSet(limits: MemoryStore["limits"]): Promise<MemoryStoreState> {
    const active = await this.pool.query(
      `SELECT id FROM rowtruth_facts
       WHERE log_id = $1 AND status = 'active'
       ORDER BY created_at DESC, id DESC
       LIMIT $2`,
      [this.logId, limits.maxActiveFacts],
    );
    const retired = await this.pool.query(
      `SELECT id FROM rowtruth_facts
       WHERE log_id = $1 AND status = 'retired'
       ORDER BY retired_at DESC NULLS LAST, created_at DESC, id DESC
       LIMIT $2`,
      [this.logId, limits.maxRetiredFacts],
    );
    const factIds = [...active.rows, ...retired.rows].map((row) => String(row.id));
    const state =
      factIds.length > 0
        ? await this.readFacts(factIds)
        : emptyState();
    const retirements = await this.pool.query(
      `SELECT memory_id, fact_id, memory_text, source, table_name, row_id,
              reason, retired_at, change_id
       FROM rowtruth_retirements
       WHERE log_id = $1
       ORDER BY id DESC
       LIMIT $2`,
      [this.logId, limits.maxRetirements],
    );
    const lastReads = await this.pool.query(
      `SELECT source, table_name, row_id, read_at, feed_can_lag, live
       FROM rowtruth_last_reads
       WHERE log_id = $1
       ORDER BY read_at DESC
       LIMIT $2`,
      [this.logId, limits.maxLastReads],
    );
    state.retirements = mapRetirements(retirements.rows).reverse();
    state.lastReads = mapLastReads(lastReads.rows);
    return state;
  }

  private async readFacts(factIds: string[]): Promise<MemoryStoreState> {
    const facts = await this.pool.query(
      `SELECT id, memory_id, text, status, created_at, retired_at, retire_reason,
              observed, tenant_id, user_id
       FROM rowtruth_facts
       WHERE log_id = $1 AND id = ANY($2::text[])
       ORDER BY created_at, id`,
      [this.logId, factIds],
    );
    const memoryIds = [...new Set(facts.rows.map((row) => String(row.memory_id)))];
    const memories =
      memoryIds.length === 0
        ? { rows: [] }
        : await this.pool.query(
            `SELECT id, text, status, created_at, retired_at, retire_reason, tenant_id, user_id
             FROM rowtruth_memories
             WHERE log_id = $1 AND id = ANY($2::text[])`,
            [this.logId, memoryIds],
          );
    const links =
      factIds.length === 0
        ? { rows: [] }
        : await this.pool.query(
            `SELECT memory_id, fact_id, source, table_name, row_id
             FROM rowtruth_links
             WHERE log_id = $1 AND fact_id = ANY($2::text[])`,
            [this.logId, factIds],
          );
    const retirements =
      factIds.length === 0
        ? { rows: [] }
        : await this.pool.query(
            `SELECT memory_id, fact_id, memory_text, source, table_name, row_id,
                    reason, retired_at, change_id
             FROM rowtruth_retirements
             WHERE log_id = $1 AND fact_id = ANY($2::text[])
             ORDER BY id`,
            [this.logId, factIds],
          );
    return assembleState(
      memories.rows,
      facts.rows,
      links.rows,
      retirements.rows,
      [],
    );
  }

  private async readState(): Promise<MemoryStoreState> {
    const memories = await this.pool.query(
      `SELECT id, text, status, created_at, retired_at, retire_reason, tenant_id, user_id
       FROM rowtruth_memories
       WHERE log_id = $1
       ORDER BY created_at, id`,
      [this.logId],
    );
    const facts = await this.pool.query(
      `SELECT id, memory_id, text, status, created_at, retired_at, retire_reason,
              observed, tenant_id, user_id
       FROM rowtruth_facts
       WHERE log_id = $1
       ORDER BY created_at, id`,
      [this.logId],
    );
    const links = await this.pool.query(
      `SELECT memory_id, fact_id, source, table_name, row_id
       FROM rowtruth_links
       WHERE log_id = $1`,
      [this.logId],
    );
    const retirements = await this.pool.query(
      `SELECT memory_id, fact_id, memory_text, source, table_name, row_id,
              reason, retired_at, change_id
       FROM rowtruth_retirements
       WHERE log_id = $1
       ORDER BY id`,
      [this.logId],
    );
    const lastReads = await this.pool.query(
      `SELECT source, table_name, row_id, read_at, feed_can_lag, live
       FROM rowtruth_last_reads
       WHERE log_id = $1`,
      [this.logId],
    );
    return assembleState(
      memories.rows,
      facts.rows,
      links.rows,
      retirements.rows,
      lastReads.rows,
    );
  }

  async reset(): Promise<void> {
    await this.pool.query("DELETE FROM rowtruth_retirements WHERE log_id = $1", [
      this.logId,
    ]);
    await this.pool.query("DELETE FROM rowtruth_links WHERE log_id = $1", [
      this.logId,
    ]);
    await this.pool.query("DELETE FROM rowtruth_facts WHERE log_id = $1", [
      this.logId,
    ]);
    await this.pool.query("DELETE FROM rowtruth_memories WHERE log_id = $1", [
      this.logId,
    ]);
    await this.pool.query("DELETE FROM rowtruth_last_reads WHERE log_id = $1", [
      this.logId,
    ]);
  }
}

function emptyState(): MemoryStoreState {
  return {
    memories: [],
    facts: [],
    links: [],
    retirements: [],
    lastReads: [],
  };
}

function assembleState(
  memoryRowsRaw: Array<Record<string, unknown>>,
  factRowsRaw: Array<Record<string, unknown>>,
  linkRowsRaw: Array<Record<string, unknown>>,
  retirementRowsRaw: Array<Record<string, unknown>>,
  lastReadRowsRaw: Array<Record<string, unknown>>,
): MemoryStoreState {
  const factRows: MemoryFact[] = factRowsRaw.map((row) => ({
    id: String(row.id),
    memoryId: String(row.memory_id),
    text: String(row.text),
    status: row.status as MemoryFact["status"],
    createdAt: new Date(String(row.created_at)),
    retiredAt: row.retired_at ? new Date(String(row.retired_at)) : undefined,
    retireReason: row.retire_reason ? String(row.retire_reason) : undefined,
    links: [],
    observed: parseObserved(row.observed),
    tenantId: row.tenant_id ? String(row.tenant_id) : undefined,
    userId: row.user_id ? String(row.user_id) : undefined,
  }));

  const linkRows: RowLink[] = linkRowsRaw.map((row) => ({
    memoryId: String(row.memory_id),
    factId: String(row.fact_id),
    source: String(row.source),
    table: String(row.table_name),
    rowId: String(row.row_id),
  }));

  for (const fact of factRows) {
    fact.links = linkRows
      .filter((link) => link.factId === fact.id)
      .map(
        (link): QualifiedRecordRef => ({
          source: link.source,
          table: link.table,
          rowId: link.rowId,
        }),
      );
  }

  const memoryRows: Memory[] = memoryRowsRaw.map((row) => ({
    id: String(row.id),
    text: String(row.text),
    status: row.status as Memory["status"],
    createdAt: new Date(String(row.created_at)),
    retiredAt: row.retired_at ? new Date(String(row.retired_at)) : undefined,
    retireReason: row.retire_reason ? String(row.retire_reason) : undefined,
    facts: factRows.filter((fact) => fact.memoryId === String(row.id)),
    tenantId: row.tenant_id ? String(row.tenant_id) : undefined,
    userId: row.user_id ? String(row.user_id) : undefined,
  }));

  return {
    memories: memoryRows,
    facts: factRows,
    links: linkRows,
    retirements: mapRetirements(retirementRowsRaw),
    lastReads: mapLastReads(lastReadRowsRaw),
  };
}

function mapRetirements(rows: Array<Record<string, unknown>>): Retirement[] {
  return rows.map((row) => ({
    memoryId: String(row.memory_id),
    factId: row.fact_id ? String(row.fact_id) : undefined,
    memoryText: String(row.memory_text),
    source: String(row.source),
    table: String(row.table_name),
    rowId: String(row.row_id),
    reason: String(row.reason),
    retiredAt: new Date(String(row.retired_at)),
    changeId: row.change_id == null ? undefined : Number(row.change_id),
  }));
}

function mapLastReads(rows: Array<Record<string, unknown>>): LastLiveRead[] {
  return rows.map((row) => ({
    source: String(row.source),
    table: String(row.table_name),
    rowId: String(row.row_id),
    readAt: new Date(String(row.read_at)),
    feedCanLag: Boolean(row.feed_can_lag),
    live: parseLive(row.live),
  }));
}

function parseObserved(value: unknown): ObservedRecord[] {
  const raw = typeof value === "string" ? JSON.parse(value) : value;
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.map((entry) => ({
    source: String(entry.source ?? ""),
    table: String(entry.table ?? ""),
    rowId: String(entry.rowId ?? ""),
    plan: entry.plan ?? null,
    status: entry.status ?? null,
    customerId: entry.customerId ?? null,
    fields: entry.fields ?? null,
    readAt: new Date(entry.readAt),
  }));
}

function parseLive(value: unknown): SubscriptionRow | null {
  if (value == null) {
    return null;
  }
  const raw = typeof value === "string" ? JSON.parse(value) : value;
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const row = raw as Record<string, unknown>;
  return {
    id: (row.id as string | number) ?? "",
    customerId: String(row.customerId ?? ""),
    plan: String(row.plan ?? ""),
    status: String(row.status ?? ""),
    updatedAt: new Date(String(row.updatedAt ?? Date.now())),
    fields:
      row.fields && typeof row.fields === "object"
        ? (row.fields as Record<string, unknown>)
        : undefined,
  };
}
