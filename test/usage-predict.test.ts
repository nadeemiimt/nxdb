import { describe, expect, it } from "vitest";
import { factScore, predictNextFact } from "../src/fact-usage.js";
import { Rowtruth } from "../src/rowtruth.js";
import { FakeAdapter } from "./fake-adapter.js";

describe("frequent and recent facts in RAM", () => {
  it("keeps a frequently used fact when the active cap is exceeded", async () => {
    const adapter = new FakeAdapter();
    const rowtruth = new Rowtruth({
      adapter,
      memoryLimits: { maxActiveFacts: 2, maxRetiredFacts: 2 },
    });
    const acme = await adapter.insert("acme", "monthly");
    await rowtruth.catchUp();

    const first = await rowtruth.saveFact("first fact", {
      table: "subscriptions",
      rowId: String(acme.id),
    });
    const second = await rowtruth.saveFact("second fact", {
      table: "subscriptions",
      rowId: String(acme.id),
    });
    const firstId = first.facts[0]?.id as string;
    for (let i = 0; i < 5; i += 1) {
      rowtruth.store.touchFact(firstId);
    }

    await rowtruth.saveFact("third fact", {
      table: "subscriptions",
      rowId: String(acme.id),
    });

    expect(rowtruth.workingSetSize().activeFacts).toBeLessThanOrEqual(2);
    expect(rowtruth.store.getFact(firstId)?.text).toBe("first fact");
    expect(rowtruth.store.getFact(second.facts[0]?.id as string)).toBeUndefined();
  });

  it("keeps a recently used fact over an unused older fact", async () => {
    const adapter = new FakeAdapter();
    const rowtruth = new Rowtruth({
      adapter,
      memoryLimits: { maxActiveFacts: 2, maxRetiredFacts: 2 },
    });
    const acme = await adapter.insert("acme", "monthly");
    const beta = await adapter.insert("beta", "monthly");
    await rowtruth.catchUp();

    const older = await rowtruth.saveFact("older unused fact", {
      table: "subscriptions",
      rowId: String(acme.id),
    });
    const recent = await rowtruth.saveFact("recently used fact", {
      table: "subscriptions",
      rowId: String(beta.id),
    });
    await rowtruth.lookupFacts({
      table: "subscriptions",
      rowId: String(beta.id),
    });
    await rowtruth.saveFact("newest fact", {
      table: "subscriptions",
      rowId: String(acme.id),
    });

    expect(rowtruth.store.getFact(recent.facts[0]?.id as string)?.text).toBe(
      "recently used fact",
    );
    expect(rowtruth.store.getFact(older.facts[0]?.id as string)).toBeUndefined();
  });
});

describe("preload prediction", () => {
  it("scores frequent use above a single recent use after idle time", () => {
    const now = Date.now();
    const frequent = factScore(
      { useCount: 8, lastUsedAt: new Date(now - 30 * 60_000) },
      now,
    );
    const recent = factScore(
      { useCount: 1, lastUsedAt: new Date(now) },
      now,
    );
    expect(frequent).toBeGreaterThan(recent);
  });

  it("predicts the highest-scoring unused fact and still live-reads before an answer", async () => {
    const adapter = new FakeAdapter();
    const rowtruth = new Rowtruth({ adapter });
    const acme = await adapter.insert("acme", "monthly");
    const beta = await adapter.insert("beta", "monthly");
    await rowtruth.catchUp();

    const acmeFact = await rowtruth.saveFact("acme is monthly", {
      table: "subscriptions",
      rowId: String(acme.id),
    });
    await rowtruth.saveFact("beta is monthly", {
      table: "subscriptions",
      rowId: String(beta.id),
    });
    for (let i = 0; i < 4; i += 1) {
      await rowtruth.lookupFacts({
        table: "subscriptions",
        rowId: String(acme.id),
      });
    }

    const prediction = predictNextFact(
      rowtruth.store.scopedFacts(),
      (id) => rowtruth.store.usageOf(id),
      new Set(),
    );
    expect(prediction?.factId).toBe(acmeFact.facts[0]?.id);

    await adapter.updateRecord("subscriptions", String(beta.id), {
      plan: "annual",
    });
    const lookup = await rowtruth.lookupFacts({
      table: "subscriptions",
      rowId: String(beta.id),
    });
    expect(lookup.records[0]?.row?.plan).toBe("annual");
    expect(lookup.liveFacts).toHaveLength(0);
    expect(lookup.retiredFacts[0]?.retireReason).toMatch(/annual/);
  });
});
