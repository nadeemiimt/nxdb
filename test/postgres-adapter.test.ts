import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PostgresAdapter } from "../src/adapters/postgres.js";
import {
  changePlanOutsideConversation,
  createPool,
  insertSubscription,
  pingDatabase,
  resetDatabase,
} from "../src/db.js";
import { Rowtruth } from "../src/rowtruth.js";
import {
  runAdapterPassCondition,
  runLiveReadBackstop,
  runWriteReceipt,
} from "./adapter-support.js";

const TEST_DATABASE_URL =
  process.env.ROWTRUTH_TEST_DATABASE_URL?.trim() ||
  process.env.DATABASE_URL?.trim() ||
  "postgres://ubuntu:ubuntu@127.0.0.1:5432/rowtruth_test";

const pool = createPool(TEST_DATABASE_URL);
let available = false;

describe("Postgres adapter", () => {
  beforeAll(async () => {
    available = await pingDatabase(pool);
    if (!available) {
      console.warn(`Skipping Postgres adapter tests: cannot reach ${TEST_DATABASE_URL}.`);
      return;
    }
    const adapter = new PostgresAdapter({
      pool,
      connectionString: TEST_DATABASE_URL,
    });
    await adapter.migrate();
  });

  beforeEach(async () => {
    if (!available) {
      return;
    }
    await resetDatabase(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("reads the live row and retires memory after an outside plan change", async () => {
    if (!available) {
      return;
    }
    const adapter = new PostgresAdapter({
      pool,
      connectionString: TEST_DATABASE_URL,
    });
    expect(adapter.changeFeed).toBe("postgres-notify");
    await runAdapterPassCondition({
      adapter,
      insert: (customerId, plan) => insertSubscription(pool, customerId, plan),
      changePlan: (customerId, plan) =>
        changePlanOutsideConversation(pool, customerId, plan),
    });
    await adapter.close();
  });

  it("reads the live row even if retirement has not run yet", async () => {
    if (!available) {
      return;
    }
    const adapter = new PostgresAdapter({
      pool,
      connectionString: TEST_DATABASE_URL,
    });
    const result = await runLiveReadBackstop({
      adapter,
      insert: (customerId, plan) => insertSubscription(pool, customerId, plan),
      changePlan: (customerId, plan) =>
        changePlanOutsideConversation(pool, customerId, plan),
    });
    expect(result.livePlan).toBe("annual");
    expect(result.memoryStillActive).toBe(true);
    await adapter.close();
  });

  it("returns a write receipt with the live value and retired memories", async () => {
    if (!available) {
      return;
    }
    const adapter = new PostgresAdapter({
      pool,
      connectionString: TEST_DATABASE_URL,
    });
    await runWriteReceipt({
      adapter,
      insert: (customerId, plan) => insertSubscription(pool, customerId, plan),
    });
    await adapter.close();
  });

  it("observes a change for one record", async () => {
    if (!available) {
      return;
    }
    const adapter = new PostgresAdapter({
      pool,
      connectionString: TEST_DATABASE_URL,
    });
    const rowtruth = new Rowtruth({ adapter });
    const seen: string[] = [];
    await adapter.migrate();
    await resetDatabase(pool);
    const seeded = await insertSubscription(pool, "acme", "monthly");
    const stop = await adapter.observeRecord(
      "subscriptions",
      String(seeded.id),
      (change) => {
        seen.push(`${change.op}:${change.rowId}`);
      },
    );
    await rowtruth.startWatching();
    await changePlanOutsideConversation(pool, "acme", "annual");
    await rowtruth.catchUp();
    stop();
    await rowtruth.stopWatching();
    expect(seen.some((entry) => entry.startsWith("UPDATE:"))).toBe(true);
    await adapter.close();
  });
});
