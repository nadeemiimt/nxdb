import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type pg from "pg";

export type MemoryMigration = {
  version: number;
  name: string;
  file: string;
};

export const MEMORY_MIGRATIONS: MemoryMigration[] = [
  {
    version: 1,
    name: "rowtruth_memory",
    file: "001_rowtruth_memory.sql",
  },
  {
    version: 2,
    name: "rowtruth_memory_log_id",
    file: "002_rowtruth_memory_log_id.sql",
  },
];

/**
 * Apply versioned migrations for Rowtruth's own tables.
 * This does not migrate customer source tables.
 */
export async function applyMemoryMigrations(pool: pg.Pool): Promise<number[]> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS rowtruth_schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);

  const applied: number[] = [];
  for (const migration of MEMORY_MIGRATIONS) {
    const existing = await pool.query(
      `SELECT 1 FROM rowtruth_schema_migrations WHERE version = $1`,
      [migration.version],
    );
    if (existing.rowCount && existing.rowCount > 0) {
      continue;
    }
    const sql = await readMigration(migration.file);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query(
        `INSERT INTO rowtruth_schema_migrations (version, name) VALUES ($1, $2)`,
        [migration.version, migration.name],
      );
      await client.query("COMMIT");
      applied.push(migration.version);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  return applied;
}

export async function appliedMemoryMigrations(
  pool: pg.Pool,
): Promise<number[]> {
  const exists = await pool.query(
    `SELECT 1 FROM information_schema.tables
     WHERE table_name = 'rowtruth_schema_migrations'`,
  );
  if (!exists.rowCount) {
    return [];
  }
  const result = await pool.query(
    `SELECT version FROM rowtruth_schema_migrations ORDER BY version`,
  );
  return result.rows.map((row) => Number(row.version));
}

async function readMigration(file: string): Promise<string> {
  const candidates = [
    fileURLToPath(new URL(`./migrations/${file}`, import.meta.url)),
    fileURLToPath(new URL(`../src/migrations/${file}`, import.meta.url)),
  ];
  for (const path of candidates) {
    try {
      return await readFile(path, "utf8");
    } catch {
      // Try the next location so compiled output can still find src/migrations.
    }
  }
  throw new Error(`Could not read memory migration ${file}`);
}
