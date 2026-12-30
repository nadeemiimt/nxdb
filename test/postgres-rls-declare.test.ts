import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresAdapter } from "../src/adapters/postgres.js";
import { createPool, pingDatabase } from "../src/db.js";
import { Rowtruth } from "../src/rowtruth.js";

const TEST_DATABASE_URL =
  process.env.ROWTRUTH_TEST_DATABASE_URL?.trim() ||
  process.env.DATABASE_URL?.trim() ||
  "postgres://ubuntu:ubuntu@127.0.0.1:5432/rowtruth_test";

const pool = createPool(TEST_DATABASE_URL);
let available = false;

describe("declared Postgres tables and RLS", () => {
  beforeAll(async () => {
    available = await pingDatabase(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("reads a declared table and honors an app-supplied RLS role", async () => {
    if (!available) {
      return;
    }
    await pool.query(`DROP TABLE IF EXISTS invoices`);
    await pool.query(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rowtruth_reader') THEN
          EXECUTE 'DROP OWNED BY rowtruth_reader';
          EXECUTE 'DROP ROLE rowtruth_reader';
        END IF;
      END
      $$;
    `);
    await pool.query(`
      CREATE TABLE invoices (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        amount TEXT NOT NULL
      );
      ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;
      ALTER TABLE invoices FORCE ROW LEVEL SECURITY;
      CREATE ROLE rowtruth_reader NOLOGIN;
      GRANT SELECT, UPDATE ON invoices TO rowtruth_reader;
      GRANT USAGE ON SCHEMA public TO rowtruth_reader;
      CREATE POLICY invoices_tenant ON invoices
        USING (tenant_id = current_setting('request.jwt.claim.sub', true));
    `);
    await pool.query(
      `INSERT INTO invoices (id, tenant_id, amount) VALUES ('inv-1', 'tenant-a', '10'), ('inv-2', 'tenant-b', '20')`,
    );

    const adapter = new PostgresAdapter({
      pool,
      connectionString: TEST_DATABASE_URL,
      rls: {
        role: "rowtruth_reader",
        jwtClaimSub: "tenant-a",
      },
    });
    await adapter.migrate();
    const rowtruth = new Rowtruth({ adapter });
    await rowtruth.declareTable("invoices");

    const visible = await rowtruth.liveRead("invoices", "inv-1");
    const hidden = await rowtruth.liveRead("invoices", "inv-2");
    expect(visible.row?.fields?.amount).toBe("10");
    expect(hidden.row).toBeNull();
    expect(visible.source).toBe("postgres");
  });
});
