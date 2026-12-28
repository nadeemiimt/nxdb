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
});
