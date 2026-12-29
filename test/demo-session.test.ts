import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DemoSession } from "../src/demo-session.js";
import { createPool, pingDatabase } from "../src/db.js";

const TEST_DATABASE_URL =
  process.env.ROWTRUTH_TEST_DATABASE_URL?.trim() ||
  process.env.DATABASE_URL?.trim() ||
  "postgres://ubuntu:ubuntu@127.0.0.1:5432/rowtruth_test";

const pool = createPool(TEST_DATABASE_URL);
let postgresAvailable = false;

describe("web demo session", () => {
  beforeAll(async () => {
    postgresAvailable = await pingDatabase(pool);
    if (!postgresAvailable) {
      console.warn(
        `Skipping demo session tests: cannot reach ${TEST_DATABASE_URL}.`,
      );
    }
  });

  afterAll(async () => {
    await pool.end();
  });

  it("keeps the tool-off answer on the old plan and the tool-on answer on the live plan", async () => {
    if (!postgresAvailable) {
      return;
    }

    const session = new DemoSession(pool, TEST_DATABASE_URL);
    await session.start();

    try {
      const before = await session.getState();
      expect(before.livePlan).toBe("monthly");

      await session.changePlan("annual");
      const afterChange = await session.getState();
      expect(afterChange.livePlan).toBe("annual");
      expect(afterChange.toolOffMemories[0]?.status).toBe("active");
      expect(afterChange.toolOnMemories[0]?.status).toBe("retired");
      expect(afterChange.retirements[0]?.reason).toMatch(/plan monthly → annual/);

      const asked = await session.ask(
        "What plan is customer acme on?",
        "compare",
      );
      const off = asked.answers.find((answer) => answer.mode === "off");
      const on = asked.answers.find((answer) => answer.mode === "on");

      expect(off?.answer).toMatch(/\bmonthly\b/i);
      expect(off?.stale).toBe(true);
      expect(off?.source).toBe("memory");

      expect(on?.answer).toMatch(/\bannual\b/i);
      expect(on?.answer).not.toMatch(/\bmonthly\b/i);
      expect(on?.stale).toBe(false);
      expect(on?.source).toBe("live-row");
      expect(on?.livePlan).toBe("annual");
      expect(on?.retirements[0]?.reason).toMatch(/plan monthly → annual/);
    } finally {
      await session.stop();
    }
  });

  it("lets a person save, look up, check freshness, write with a receipt, and keep a two-row memory", async () => {
    if (!postgresAvailable) {
      return;
    }

    const session = new DemoSession(pool, TEST_DATABASE_URL);
    await session.start();

    try {
      await session.saveFact("Customer acme prefers email receipts", ["acme"]);
      const lookup = await session.lookupFacts(["acme"]);
      expect(lookup.lookup.liveFacts.some((fact) => /email receipts/.test(fact.text))).toBe(
        true,
      );
      expect(lookup.lookup.records[0]?.plan).toBe("monthly");

      const freshBefore = await session.checkFreshness(["acme"]);
      expect(freshBefore.freshness.changed).toBe(false);
      expect(freshBefore.freshness.records[0]?.plan).toBe("monthly");

      await session.saveTwoRowMemory();
      const receipt = await session.writePlan("acme", "annual");
      expect(receipt.receipt.plan).toBe("annual");
      expect(receipt.receipt.retiredMemories.length).toBeGreaterThan(0);
      expect(receipt.receipt.retiredMemories[0]?.reason).toMatch(
        /plan monthly → annual/,
      );

      const freshness = await session.checkFreshness(["acme"]);
      expect(freshness.freshness.changed).toBe(true);
      expect(freshness.freshness.records[0]?.plan).toBe("annual");
      expect(freshness.freshness.records[0]?.retirementReasons[0]).toMatch(
        /plan monthly → annual/,
      );

      const both = await session.lookupFacts(["acme", "beta"]);
      expect(
        both.lookup.retiredFacts.some((fact) =>
          /Customer acme is on the monthly plan/.test(fact.text),
        ),
      ).toBe(true);
      expect(
        both.lookup.liveFacts.some((fact) =>
          /Customer beta is on the monthly plan/.test(fact.text),
        ),
      ).toBe(true);
      expect(both.lookup.records.find((record) => record.customerId === "beta")?.plan).toBe(
        "monthly",
      );
    } finally {
      await session.stop();
    }
  });
});
