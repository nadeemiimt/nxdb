import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PostgresAdapter } from "../src/adapters/postgres.js";
import {
  createPool,
  insertSubscription,
  pingDatabase,
  resetDatabase,
} from "../src/db.js";
import { applyMemoryMigrations } from "../src/migrate-memory.js";
import { Rowtruth } from "../src/rowtruth.js";

const TEST_DATABASE_URL =
  process.env.ROWTRUTH_TEST_DATABASE_URL?.trim() ||
  process.env.DATABASE_URL?.trim() ||
  "postgres://ubuntu:ubuntu@127.0.0.1:5432/rowtruth_test";

const pool = createPool(TEST_DATABASE_URL);
let available = false;

describe("durable store bounds process memory", () => {
  beforeAll(async () => {
    available = await pingDatabase(pool);
    if (!available) {
      console.warn(`Skipping durable memory-bound tests: cannot reach ${TEST_DATABASE_URL}.`);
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

  it("hydrates evicted facts from Postgres and still live-reads the source row", async () => {
    if (!available) {
      return;
    }
    const adapter = new PostgresAdapter({
      pool,
      connectionString: TEST_DATABASE_URL,
    });
    const rowtruth = new Rowtruth({
      adapter,
      memoryPool: pool,
      memoryLimits: { maxActiveFacts: 2, maxRetiredFacts: 2 },
    });
    await rowtruth.migrate();
    const subscription = await insertSubscription(pool, "acme", "monthly");
    await rowtruth.catchUp();

    const first = await rowtruth.saveFact("first monthly fact", {
      table: "subscriptions",
      rowId: String(subscription.id),
    });
    await rowtruth.saveFact("second monthly fact", {
      table: "subscriptions",
      rowId: String(subscription.id),
    });
    await rowtruth.saveFact("third monthly fact", {
      table: "subscriptions",
      rowId: String(subscription.id),
    });

    expect(rowtruth.workingSetSize().activeFacts).toBeLessThanOrEqual(2);

    const lookup = await rowtruth.lookupFacts({
      table: "subscriptions",
      rowId: String(subscription.id),
    });
    expect(lookup.records[0]?.row?.plan).toBe("monthly");
    expect(lookup.liveFacts.map((fact) => fact.text)).toEqual(
      expect.arrayContaining([
        "first monthly fact",
        "second monthly fact",
        "third monthly fact",
      ]),
    );

    const why = await rowtruth.explainRetirement(first.facts[0]!.id);
    expect(why.text).toBe("first monthly fact");
  });
});
