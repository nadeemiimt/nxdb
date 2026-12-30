import { describe, expect, it } from "vitest";
import { AgentMemoryTool } from "../src/agent-tools.js";
import { SupportAgent } from "../src/agent.js";
import { MemoryStore } from "../src/memory-store.js";
import { Rowtruth } from "../src/rowtruth.js";
import { FakeAdapter } from "./fake-adapter.js";

async function setup() {
  const adapter = new FakeAdapter();
  const rowtruth = new Rowtruth({ adapter });
  const tool = new AgentMemoryTool(rowtruth);
  const acme = await adapter.insert("acme", "monthly");
  const beta = await adapter.insert("beta", "monthly");
  await rowtruth.catchUp();
  return { adapter, rowtruth, tool, acme, beta };
}

describe("agent memory tool", () => {
  it("saves a fact linked to a record and looks up the live fact", async () => {
    const { tool, acme } = await setup();
    const memory = await tool.saveFact("Customer acme is on the monthly plan", {
      table: "subscriptions",
      rowId: String(acme.id),
    });

    const lookup = await tool.lookupFacts({
      table: "subscriptions",
      rowId: String(acme.id),
    });

    expect(memory.status).toBe("active");
    expect(lookup.liveFacts).toHaveLength(1);
    expect(lookup.liveFacts[0]?.text).toMatch(/monthly/);
    expect(lookup.retiredFacts).toHaveLength(0);
    expect(lookup.records[0]?.row?.plan).toBe("monthly");
  });

  it("explains why an old fact was retired", async () => {
    const { tool, adapter, acme } = await setup();
    const memory = await tool.saveFact("Customer acme is on the monthly plan", {
      table: "subscriptions",
      rowId: String(acme.id),
    });
    await adapter.updateRecord("subscriptions", String(acme.id), {
      plan: "annual",
    });

    const lookup = await tool.lookupFacts({
      table: "subscriptions",
      rowId: String(acme.id),
    });
    const explanation = await tool.explainRetirement(memory.facts[0]!.id);

    expect(lookup.liveFacts).toHaveLength(0);
    expect(lookup.retiredFacts).toHaveLength(1);
    expect(explanation.status).toBe("retired");
    expect(explanation.reason).toMatch(/plan monthly → annual/);
    expect(explanation.rowId).toBe(String(acme.id));
  });
});

describe("freshness check", () => {
  it("reports that the linked row changed and returns the live value plus the reason", async () => {
    const { tool, adapter, acme } = await setup();
    await tool.saveFact("Customer acme is on the monthly plan", {
      table: "subscriptions",
      rowId: String(acme.id),
    });

    const before = await tool.checkFreshness({
      table: "subscriptions",
      rowId: String(acme.id),
    });
    expect(before.changed).toBe(false);
    expect(before.records[0]?.live?.plan).toBe("monthly");

    await adapter.updateRecord("subscriptions", String(acme.id), {
      plan: "annual",
    });
    const after = await tool.checkFreshness({
      table: "subscriptions",
      rowId: String(acme.id),
    });

    expect(after.changed).toBe(true);
    expect(after.records[0]?.live?.plan).toBe("annual");
    expect(after.records[0]?.retirementReasons[0]).toMatch(
      /plan monthly → annual/,
    );
    expect(after.liveFacts).toHaveLength(0);
  });

  it("uses the live row as the backstop when the change feed has not retired the fact", async () => {
    const { tool, adapter, rowtruth, acme } = await setup();
    await tool.saveFact("Customer acme is on the monthly plan", {
      table: "subscriptions",
      rowId: String(acme.id),
    });
    await adapter.updateWithoutChangeLog(String(acme.id), { plan: "annual" });

    const freshness = await tool.checkFreshness({
      table: "subscriptions",
      rowId: String(acme.id),
    });
    const agent = new SupportAgent(rowtruth);
    const answer = await agent.askAboutPlan("acme", undefined, {
      catchUp: false,
    });

    expect(freshness.changed).toBe(true);
    expect(freshness.records[0]?.live?.plan).toBe("annual");
    expect(freshness.records[0]?.retirementReasons[0]).toMatch(
      /plan monthly → annual/,
    );
    expect(answer.answer).toMatch(/\bannual\b/i);
    expect(answer.answer).not.toMatch(/\bmonthly\b/i);
  });
});

describe("write with a receipt", () => {
  it("returns the new value and the memories retired by the write", async () => {
    const { tool, acme, beta } = await setup();
    const acmeMemory = await tool.saveFact(
      "Customer acme is on the monthly plan",
      { table: "subscriptions", rowId: String(acme.id) },
    );
    const betaMemory = await tool.saveFact(
      "Customer beta is on the monthly plan",
      { table: "subscriptions", rowId: String(beta.id) },
    );

    const receipt = await tool.writeRecord("subscriptions", String(acme.id), {
      plan: "annual",
    });

    expect(receipt.row.plan).toBe("annual");
    expect(receipt.retiredMemories).toHaveLength(1);
    expect(receipt.retiredMemories[0]?.memoryId).toBe(acmeMemory.id);
    expect(receipt.retiredMemories[0]?.reason).toMatch(/plan monthly → annual/);
    expect(betaMemory.status).toBe("active");
  });
});

describe("multi-record memory", () => {
  it("lets one memory depend on several rows and retires only the facts tied to the changed row", async () => {
    const { tool, adapter, rowtruth, acme, beta } = await setup();
    const memory = await tool.saveFacts([
      {
        text: "Customer acme is on the monthly plan",
        records: { table: "subscriptions", rowId: String(acme.id) },
      },
      {
        text: "Customer beta is on the monthly plan",
        records: { table: "subscriptions", rowId: String(beta.id) },
      },
    ]);

    await adapter.updateRecord("subscriptions", String(acme.id), {
      plan: "annual",
    });
    const lookup = await tool.lookupFacts([
      { table: "subscriptions", rowId: String(acme.id) },
      { table: "subscriptions", rowId: String(beta.id) },
    ]);

    expect(memory.facts).toHaveLength(2);
    expect(lookup.retiredFacts.map((fact) => fact.text)).toEqual([
      "Customer acme is on the monthly plan",
    ]);
    expect(lookup.liveFacts.map((fact) => fact.text)).toEqual([
      "Customer beta is on the monthly plan",
    ]);
    expect(rowtruth.store.getMemory(memory.id)?.status).toBe("active");
    expect(lookup.records[0]?.row?.plan).toBe("annual");
    expect(lookup.records[1]?.row?.plan).toBe("monthly");
  });

  it("retires a fact that itself depends on several rows when one of those rows changes", async () => {
    const { tool, adapter, acme, beta } = await setup();
    const memory = await tool.saveFact(
      "acme and beta are both on the monthly plan",
      [
        { table: "subscriptions", rowId: String(acme.id) },
        { table: "subscriptions", rowId: String(beta.id) },
      ],
    );

    const receipt = await tool.writeRecord("subscriptions", String(acme.id), {
      plan: "annual",
    });
    const betaLookup = await tool.lookupFacts({
      table: "subscriptions",
      rowId: String(beta.id),
    });

    expect(receipt.retiredMemories[0]?.memoryId).toBe(memory.id);
    expect(memory.facts[0]?.status).toBe("retired");
    expect(betaLookup.liveFacts).toHaveLength(0);
    expect(betaLookup.retiredFacts[0]?.retireReason).toMatch(
      /plan monthly → annual/,
    );
    expect(betaLookup.records[0]?.row?.plan).toBe("monthly");
  });
});

describe("memory store facts", () => {
  it("keeps a sibling fact active when another fact in the same memory is retired", () => {
    const store = new MemoryStore();
    const memory = store.rememberFacts([
      {
        text: "Customer acme is on the monthly plan",
        links: [{ table: "subscriptions", rowId: "1" }],
      },
      {
        text: "Customer beta is on the monthly plan",
        links: [{ table: "subscriptions", rowId: "2" }],
      },
    ]);

    store.retireLinked(
      "subscriptions",
      "1",
      "subscriptions row 1 changed (plan monthly → annual) at 2026-12-28T16:00:00.000Z",
    );

    expect(memory.facts[0]?.status).toBe("retired");
    expect(memory.facts[1]?.status).toBe("active");
    expect(memory.status).toBe("active");
  });
});
