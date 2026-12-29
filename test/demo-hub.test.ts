import { afterAll, describe, expect, it } from "vitest";
import { DemoHub } from "../src/demo-hub.js";
import { createPool, databaseUrl } from "../src/db.js";

const pool = createPool(
  process.env.ROWTRUTH_TEST_DATABASE_URL?.trim() ||
    process.env.DATABASE_URL?.trim() ||
    "postgres://ubuntu:ubuntu@127.0.0.1:5432/rowtruth_test",
);

describe("web demo database picker", () => {
  const hub = new DemoHub(
    pool,
    process.env.ROWTRUTH_TEST_DATABASE_URL?.trim() ||
      process.env.DATABASE_URL?.trim() ||
      "postgres://ubuntu:ubuntu@127.0.0.1:5432/rowtruth_test",
  );

  afterAll(async () => {
    await hub.stop();
    await pool.end();
  });

  it("runs the same tool-off and tool-on flow on each database that is up", async () => {
    await hub.start();
    const listed = await hub.listDatabases();
    const available = listed.filter((entry) => entry.available);
    expect(available.length).toBeGreaterThan(0);

    for (const database of available) {
      const selected = await hub.select(database.id);
      expect(selected.available).toBe(true);
      expect(selected.livePlan).toBe("monthly");

      await hub.changePlan("annual");
      const afterChange = await hub.getState();
      expect(afterChange.livePlan).toBe("annual");
      expect(afterChange.toolOffMemories[0]?.status).toBe("active");
      expect(afterChange.toolOnMemories[0]?.status).toBe("retired");
      expect(afterChange.pipeline.map((step) => step.id)).toEqual([
        "write",
        "stored",
        "change",
        "memory",
      ]);

      const asked = await hub.ask("What plan is customer acme on?", "compare");
      const off = asked.answers.find((answer) => answer.mode === "off");
      const on = asked.answers.find((answer) => answer.mode === "on");
      expect(off?.answer).toMatch(/\bmonthly\b/i);
      expect(off?.stale).toBe(true);
      expect(on?.answer).toMatch(/\bannual\b/i);
      expect(on?.retirements[0]?.reason).toMatch(/plan monthly → annual/);
    }
  });

  it("reports a missing database instead of inventing a result", async () => {
    await hub.start();
    const listed = await hub.listDatabases();
    const missing = listed.find((entry) => !entry.available);
    if (!missing) {
      const state = await hub.select("postgres");
      expect(state.available).toBe(true);
      return;
    }
    const state = await hub.select(missing.id);
    expect(state.available).toBe(false);
    expect(state.livePlan).toBeNull();
    expect(state.unavailableReason).toMatch(/not running/i);
    await expect(hub.changePlan("annual")).rejects.toThrow(/not running/i);
  });
});
