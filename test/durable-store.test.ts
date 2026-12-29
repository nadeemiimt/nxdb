import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PostgresAdapter } from "../src/adapters/postgres.js";
import {
  createPool,
  insertSubscription,
  pingDatabase,
  resetDatabase,
} from "../src/db.js";
import { PostgresMemoryLog } from "../src/durable-store.js";
import { applyMemoryMigrations } from "../src/migrate-memory.js";
import { MemoryStore } from "../src/memory-store.js";
import { Rowtruth } from "../src/rowtruth.js";

const TEST_DATABASE_URL =
  process.env.ROWTRUTH_TEST_DATABASE_URL?.trim() ||
  process.env.DATABASE_URL?.trim() ||
  "postgres://ubuntu:ubuntu@127.0.0.1:5432/rowtruth_test";

const pool = createPool(TEST_DATABASE_URL);
let available = false;

describe("durable memory log", () => {
  beforeAll(async () => {
    available = await pingDatabase(pool);
    if (!available) {
      console.warn(`Skipping durable store tests: cannot reach ${TEST_DATABASE_URL}.`);
    }
  });

  beforeEach(async () => {
    if (!available) {
      return;
    }
    const adapter = new PostgresAdapter({
      pool,
      connectionString: TEST_DATABASE_URL,
    });
    await adapter.migrate();
    await applyMemoryMigrations(pool);
    await resetDatabase(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("applies versioned migrations for Rowtruth tables only", async () => {
    if (!available) {
      return;
    }
    const applied = await applyMemoryMigrations(pool);
    expect(applied).toEqual([]);
    const versions = await pool.query(
      `SELECT version, name FROM rowtruth_schema_migrations ORDER BY version`,
    );
    expect(versions.rows.map((row) => row.version)).toEqual([1, 2]);
    const sourceCopy = await pool.query(
      `SELECT 1 FROM information_schema.tables WHERE table_name = 'rowtruth_source_rows'`,
    );
    expect(sourceCopy.rowCount).toBe(0);
  });

  it("reloads facts and retirements without copying source rows as the system of record", async () => {
    if (!available) {
      return;
    }
    const adapter = new PostgresAdapter({
      pool,
      connectionString: TEST_DATABASE_URL,
    });
    const first = new Rowtruth({
      adapter,
      memoryPool: pool,
    });
    await first.migrate();
    const subscription = await insertSubscription(pool, "acme", "monthly");
    await first.catchUp();
    const memory = await first.saveFact("Customer acme is on the monthly plan", {
      table: "subscriptions",
      rowId: String(subscription.id),
    });
    await first.writeRecord("subscriptions", String(subscription.id), {
      plan: "annual",
    });
    await first.persist();

    const secondStore = new MemoryStore({ defaultSource: "postgres" });
    const log = new PostgresMemoryLog(pool);
    await log.load(secondStore);
    const fact = secondStore.getFact(memory.facts[0]!.id);
    expect(fact?.status).toBe("retired");
    expect(fact?.retireReason).toMatch(/plan monthly → annual/);
    expect(secondStore.links[0]?.source).toBe("postgres");

    const live = await adapter.readRecord(
      "subscriptions",
      String(subscription.id),
    );
    expect(live?.plan).toBe("annual");
  });

  it("keeps two memory logs in the same database from overwriting each other", async () => {
    if (!available) {
      return;
    }
    const first = new MemoryStore({ defaultSource: "postgres" });
    const second = new MemoryStore({ defaultSource: "postgres" });
    first.remember("Session fact", [{ table: "subscriptions", rowId: "1" }]);
    second.remember("Multi-source fact", [
      { source: "mongodb", table: "subscriptions", rowId: "abc" },
    ]);

    const sessionLog = new PostgresMemoryLog(pool, "demo-session");
    const multiLog = new PostgresMemoryLog(pool, "demo-multi");
    await sessionLog.migrate();
    await sessionLog.save(first);
    await multiLog.save(second);

    first.remember("Session fact after rewrite", [
      { table: "subscriptions", rowId: "1" },
    ]);
    await sessionLog.save(first);

    const reloaded = new MemoryStore({ defaultSource: "postgres" });
    await multiLog.load(reloaded);
    expect(reloaded.facts.map((fact) => fact.text)).toEqual(["Multi-source fact"]);
  });
});
