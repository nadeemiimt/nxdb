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

    const factRows: MemoryFact[] = facts.rows.map((row) => ({
      id: String(row.id),
      memoryId: String(row.memory_id),
      text: String(row.text),
      status: row.status,
      createdAt: new Date(row.created_at),
      retiredAt: row.retired_at ? new Date(row.retired_at) : undefined,
      retireReason: row.retire_reason ?? undefined,
      links: [],
      observed: parseObserved(row.observed),
      tenantId: row.tenant_id ?? undefined,
      userId: row.user_id ?? undefined,
    }));

    const linkRows: RowLink[] = links.rows.map((row) => ({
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

    const memoryRows: Memory[] = memories.rows.map((row) => ({
      id: String(row.id),
      text: String(row.text),
      status: row.status,
      createdAt: new Date(row.created_at),
      retiredAt: row.retired_at ? new Date(row.retired_at) : undefined,
      retireReason: row.retire_reason ?? undefined,
      facts: factRows.filter((fact) => fact.memoryId === String(row.id)),
      tenantId: row.tenant_id ?? undefined,
      userId: row.user_id ?? undefined,
    }));

    const state: MemoryStoreState = {
      memories: memoryRows,
      facts: factRows,
      links: linkRows,
      retirements: retirements.rows.map(
        (row): Retirement => ({
          memoryId: String(row.memory_id),
          factId: row.fact_id ? String(row.fact_id) : undefined,
          memoryText: String(row.memory_text),
          source: String(row.source),
          table: String(row.table_name),
          rowId: String(row.row_id),
          reason: String(row.reason),
          retiredAt: new Date(row.retired_at),
          changeId: row.change_id == null ? undefined : Number(row.change_id),
        }),
      ),
      lastReads: lastReads.rows.map(
        (row): LastLiveRead => ({
          source: String(row.source),
          table: String(row.table_name),
          rowId: String(row.row_id),
          readAt: new Date(row.read_at),
          feedCanLag: Boolean(row.feed_can_lag),
          live: parseLive(row.live),
        }),
      ),
    };
    store.restore(state);
  }

  async save(store: MemoryStore): Promise<void> {
    const state = store.snapshot();
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM rowtruth_retirements WHERE log_id = $1", [
        this.logId,
      ]);
      await client.query("DELETE FROM rowtruth_links WHERE log_id = $1", [
        this.logId,
      ]);
      await client.query("DELETE FROM rowtruth_facts WHERE log_id = $1", [
        this.logId,
      ]);
      await client.query("DELETE FROM rowtruth_memories WHERE log_id = $1", [
        this.logId,
      ]);
      await client.query("DELETE FROM rowtruth_last_reads WHERE log_id = $1", [
        this.logId,
      ]);

      for (const memory of state.memories) {
        await client.query(
          `INSERT INTO rowtruth_memories
             (id, text, status, created_at, retired_at, retire_reason, tenant_id, user_id, log_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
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
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11)`,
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
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [link.memoryId, link.factId, link.source, link.table, link.rowId, this.logId],
        );
      }
      for (const retirement of state.retirements) {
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
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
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
