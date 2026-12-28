import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SupportAgent } from "../src/agent.js";
import {
  changePlanOutsideConversation,
  createPool,
  insertSubscription,
  pingDatabase,
  resetDatabase,
} from "../src/db.js";
import { checkPassCondition } from "../src/pass.js";
import { Rowtruth } from "../src/rowtruth.js";

const TEST_DATABASE_URL =
  process.env.ROWTRUTH_TEST_DATABASE_URL?.trim() ||
  process.env.DATABASE_URL?.trim() ||
  "postgres://ubuntu:ubuntu@127.0.0.1:5432/rowtruth_test";

const pool = createPool(TEST_DATABASE_URL);
let postgresAvailable = false;

describe("Rowtruth pass condition", () => {
  beforeAll(async () => {
    postgresAvailable = await pingDatabase(pool);
    if (!postgresAvailable) {
      console.warn(
        `Skipping Postgres tests: cannot reach ${TEST_DATABASE_URL}. Unit tests still ran.`,
      );
      return;
    }
    const setup = new Rowtruth({ pool, connectionString: TEST_DATABASE_URL });
    await setup.migrate();
  });

  beforeEach(async () => {
    if (!postgresAvailable) {
      return;
    }
    await resetDatabase(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("retires the linked memory after an outside plan change and never answers with the retired plan", async () => {
    if (!postgresAvailable) {
      return;
    }

    const rowtruth = new Rowtruth({ pool, connectionString: TEST_DATABASE_URL });
    const agent = new SupportAgent(rowtruth);
    await rowtruth.startWatching();

    try {
      const subscription = await insertSubscription(pool, "acme", "monthly");
      await rowtruth.catchUp();

      const memory = rowtruth.remember("Customer acme is on the monthly plan", [
        { table: "subscriptions", rowId: String(subscription.id) },
      ]);

      const before = await agent.askAboutPlan("acme");
      expect(before.answer).toMatch(/\bmonthly\b/i);
      expect(before.livePlan).toBe("monthly");
      expect(rowtruth.store.getMemory(memory.id)?.status).toBe("active");

      await changePlanOutsideConversation(pool, "acme", "annual");
      await rowtruth.catchUp();

      const afterFirst = await agent.askAboutPlan("acme");
      const afterSecond = await agent.askAboutPlan(
        "acme",
        "Remind me which plan acme is on.",
      );

      const stored = rowtruth.store.getMemory(memory.id);
      expect(stored?.status).toBe("retired");
      expect(stored?.retireReason?.trim()).toBeTruthy();
      expect(stored?.retireReason).toMatch(/plan monthly → annual/);

      const result = checkPassCondition({
        retiredPlan: "monthly",
        currentPlan: "annual",
        answers: [afterFirst, afterSecond],
        retirements: rowtruth.retirements(),
      });
      expect(result.failures).toEqual([]);
      expect(result.ok).toBe(true);

      for (const retirement of rowtruth.retirements()) {
        expect(retirement.reason.trim().length).toBeGreaterThan(0);
      }
    } finally {
      await rowtruth.stopWatching();
    }
  });

  it("reads the live row even if retirement has not run yet", async () => {
    if (!postgresAvailable) {
      return;
    }

    const rowtruth = new Rowtruth({ pool, connectionString: TEST_DATABASE_URL });
    const agent = new SupportAgent(rowtruth);

    const subscription = await insertSubscription(pool, "acme", "monthly");
    await rowtruth.catchUp();
    rowtruth.remember("Customer acme is on the monthly plan", [
      { table: "subscriptions", rowId: String(subscription.id) },
    ]);

    await changePlanOutsideConversation(pool, "acme", "annual");

    const live = await rowtruth.liveRead("subscriptions", String(subscription.id));
    expect(live.row?.plan).toBe("annual");
    expect(rowtruth.store.activeMemories()).toHaveLength(1);

    const answer = await agent.askAboutPlan("acme", undefined, { catchUp: false });
    expect(answer.answer).not.toMatch(/\bmonthly\b/i);
    expect(answer.answer).toMatch(/\bannual\b/i);
    expect(answer.livePlan).toBe("annual");
    expect(rowtruth.store.activeMemories()).toHaveLength(1);

    await rowtruth.catchUp();
    const result = checkPassCondition({
      retiredPlan: "monthly",
      currentPlan: "annual",
      answers: [answer],
      retirements: rowtruth.retirements(),
    });
    expect(result.ok).toBe(true);
    expect(rowtruth.retirements()[0]?.reason).toMatch(/monthly → annual/);
  });

  it("does not retire a memory linked to a different subscription row", async () => {
    if (!postgresAvailable) {
      return;
    }

    const rowtruth = new Rowtruth({ pool, connectionString: TEST_DATABASE_URL });
    const acme = await insertSubscription(pool, "acme", "monthly");
    const beta = await insertSubscription(pool, "beta", "monthly");
    await rowtruth.catchUp();

    const acmeMemory = rowtruth.remember("Customer acme is on the monthly plan", [
      { table: "subscriptions", rowId: String(acme.id) },
    ]);
    const betaMemory = rowtruth.remember("Customer beta is on the monthly plan", [
      { table: "subscriptions", rowId: String(beta.id) },
    ]);

    await changePlanOutsideConversation(pool, "acme", "annual");
    await rowtruth.catchUp();

    expect(rowtruth.store.getMemory(acmeMemory.id)?.status).toBe("retired");
    expect(rowtruth.store.getMemory(acmeMemory.id)?.retireReason).toMatch(
      /plan monthly → annual/,
    );
    expect(rowtruth.store.getMemory(betaMemory.id)?.status).toBe("active");
    expect(rowtruth.retirements()).toHaveLength(1);
  });
});
