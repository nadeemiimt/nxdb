import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type { RowChange, SubscriptionRow } from "./types.js";

const { Pool, Client } = pg;

export const DEFAULT_DATABASE_URL =
  "postgres://ubuntu:ubuntu@127.0.0.1:5432/rowtruth";

export function databaseUrl(fallback = DEFAULT_DATABASE_URL): string {
  return process.env.DATABASE_URL?.trim() || fallback;
}

export function createPool(connectionString = databaseUrl()): pg.Pool {
  return new Pool({ connectionString, connectionTimeoutMillis: 2000 });
}

export async function createListenClient(
  connectionString = databaseUrl(),
): Promise<pg.Client> {
  const client = new Client({ connectionString });
  await client.connect();
  return client;
}

export async function applySchema(pool: pg.Pool): Promise<void> {
  const candidates = [
    fileURLToPath(new URL("./schema.sql", import.meta.url)),
    fileURLToPath(new URL("../src/schema.sql", import.meta.url)),
  ];
  let sql: string | undefined;
  for (const schemaPath of candidates) {
    try {
      sql = await readFile(schemaPath, "utf8");
      break;
    } catch {
      // Try the next location so compiled output can still find src/schema.sql.
    }
  }
  if (!sql) {
    throw new Error("Could not read src/schema.sql");
  }
  await pool.query(sql);
}

export async function resetDatabase(pool: pg.Pool): Promise<void> {
  await pool.query("TRUNCATE row_changes, subscriptions RESTART IDENTITY CASCADE");
  const memory = await pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_name = 'rowtruth_memories'`,
  );
  if (memory.rowCount) {
    await pool.query(`
      TRUNCATE rowtruth_retirements, rowtruth_links, rowtruth_facts,
               rowtruth_memories, rowtruth_last_reads
      RESTART IDENTITY
    `);
  }
}

export async function pingDatabase(pool: pg.Pool): Promise<boolean> {
  try {
    await pool.query("SELECT 1");
    return true;
  } catch {
    return false;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value == null) {
    return null;
  }
  if (typeof value === "object") {
    return value as Record<string, unknown>;
  }
  return null;
}

export function mapSubscription(row: pg.QueryResultRow): SubscriptionRow {
  return {
    id: Number(row.id),
    customerId: String(row.customer_id),
    plan: String(row.plan),
    status: String(row.status),
    updatedAt: new Date(row.updated_at),
  };
}

export function mapChange(row: pg.QueryResultRow): RowChange {
  return {
    id: Number(row.id),
    tableName: String(row.table_name),
    rowId: String(row.row_id),
    op: row.op as RowChange["op"],
    oldRow: asRecord(row.old_row),
    newRow: asRecord(row.new_row),
    changedAt: new Date(row.changed_at),
  };
}

type Queryable = Pick<pg.Pool, "query">;

export async function readSubscriptionByCustomer(
  pool: Queryable,
  customerId: string,
): Promise<SubscriptionRow | null> {
  const result = await pool.query(
    `SELECT id, customer_id, plan, status, updated_at
     FROM subscriptions
     WHERE customer_id = $1`,
    [customerId],
  );
  return result.rows[0] ? mapSubscription(result.rows[0]) : null;
}

export async function updateSubscriptionById(
  pool: Queryable,
  rowId: string,
  patch: { plan?: string; status?: string },
): Promise<SubscriptionRow> {
  if (patch.plan == null && patch.status == null) {
    throw new Error("A record update needs a plan or status");
  }
  const result = await pool.query(
    `UPDATE subscriptions
     SET plan = COALESCE($2, plan),
         status = COALESCE($3, status),
         updated_at = now()
     WHERE id = $1
     RETURNING id, customer_id, plan, status, updated_at`,
    [rowId, patch.plan ?? null, patch.status ?? null],
  );
  if (!result.rows[0]) {
    throw new Error(`No subscriptions row ${rowId}`);
  }
  return mapSubscription(result.rows[0]);
}

export async function readSubscriptionById(
  pool: Queryable,
  rowId: string,
): Promise<SubscriptionRow | null> {
  const result = await pool.query(
    `SELECT id, customer_id, plan, status, updated_at
     FROM subscriptions
     WHERE id = $1`,
    [rowId],
  );
  return result.rows[0] ? mapSubscription(result.rows[0]) : null;
}

export async function insertSubscription(
  pool: pg.Pool,
  customerId: string,
  plan: string,
  status = "active",
): Promise<SubscriptionRow> {
  const result = await pool.query(
    `INSERT INTO subscriptions (customer_id, plan, status)
     VALUES ($1, $2, $3)
     RETURNING id, customer_id, plan, status, updated_at`,
    [customerId, plan, status],
  );
  return mapSubscription(result.rows[0]);
}

/** Direct database write, as if a billing system changed the plan outside any conversation. */
export async function changePlanOutsideConversation(
  pool: pg.Pool,
  customerId: string,
  plan: string,
): Promise<SubscriptionRow> {
  const result = await pool.query(
    `UPDATE subscriptions
     SET plan = $2, updated_at = now()
     WHERE customer_id = $1
     RETURNING id, customer_id, plan, status, updated_at`,
    [customerId, plan],
  );
  if (!result.rows[0]) {
    throw new Error(`No subscription for customer ${customerId}`);
  }
  return mapSubscription(result.rows[0]);
}
