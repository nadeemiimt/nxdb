import { describe, expect, it } from "vitest";
import { MemoryStore } from "../src/memory-store.js";
import { checkPassCondition } from "../src/pass.js";
import { retirementReason } from "../src/reason.js";
import type { AgentAnswer, RowChange } from "../src/types.js";

describe("in-process memory store", () => {
  it("requires the app to declare which rows a memory depends on", () => {
    const store = new MemoryStore();
    expect(() => store.remember("Customer acme is on the monthly plan", [])).toThrow(
      /row link/,
    );
  });

  it("retires only memories linked to the changed row and records why", () => {
    const store = new MemoryStore();
    const acme = store.remember("Customer acme is on the monthly plan", [
      { table: "subscriptions", rowId: "1" },
    ]);
    const beta = store.remember("Customer beta is on the monthly plan", [
      { table: "subscriptions", rowId: "2" },
    ]);

    const retired = store.retireLinked(
      "subscriptions",
      "1",
      "subscriptions row 1 changed (plan monthly → annual) at 2026-12-28T16:00:00.000Z",
      9,
    );

    expect(retired).toHaveLength(1);
    expect(retired[0]?.memoryId).toBe(acme.id);
    expect(retired[0]?.reason).toMatch(/plan monthly → annual/);
    expect(store.getMemory(acme.id)?.status).toBe("retired");
    expect(store.getMemory(acme.id)?.retireReason).toBe(retired[0]?.reason);
    expect(store.getMemory(beta.id)?.status).toBe("active");
  });

  it("refuses a retirement with an empty reason", () => {
    const store = new MemoryStore();
    store.remember("Customer acme is on the monthly plan", [
      { table: "subscriptions", rowId: "1" },
    ]);
    expect(() => store.retireLinked("subscriptions", "1", "  ")).toThrow(
      /reason/,
    );
  });
});

describe("retirement reason", () => {
  it("names the plan change that retired the memory", () => {
    const change: RowChange = {
      id: 3,
      tableName: "subscriptions",
      rowId: "1",
      op: "UPDATE",
      oldRow: { plan: "monthly", status: "active", customer_id: "acme" },
      newRow: { plan: "annual", status: "active", customer_id: "acme" },
      changedAt: new Date("2026-12-28T16:00:00.000Z"),
    };
    expect(retirementReason(change)).toBe(
      "subscriptions row 1 changed (plan monthly → annual) at 2026-12-28T16:00:00.000Z",
    );
  });
});

describe("pass condition checker", () => {
  const liveAnswer: AgentAnswer = {
    question: "What plan is customer acme on?",
    answer: "Customer acme is on the annual plan.",
    livePlan: "annual",
    liveReadAt: new Date("2026-12-28T16:00:01.000Z"),
    usedMemoryIds: [],
    retiredMemories: [],
  };

  it("fails when an answer still uses the retired plan", () => {
    const result = checkPassCondition({
      retiredPlan: "monthly",
      currentPlan: "annual",
      answers: [
        {
          ...liveAnswer,
          answer: "Customer acme is on the monthly plan.",
          livePlan: "monthly",
        },
      ],
      retirements: [
        {
          memoryId: "m1",
          memoryText: "Customer acme is on the monthly plan",
          source: "postgres",
          table: "subscriptions",
          rowId: "1",
          reason: "subscriptions row 1 changed (plan monthly → annual)",
          retiredAt: new Date(),
        },
      ],
    });
    expect(result.ok).toBe(false);
    expect(result.failures.join("\n")).toMatch(/retired plan/);
  });

  it("fails when a retirement has no reason", () => {
    const result = checkPassCondition({
      retiredPlan: "monthly",
      currentPlan: "annual",
      answers: [liveAnswer],
      retirements: [
        {
          memoryId: "m1",
          memoryText: "Customer acme is on the monthly plan",
          source: "postgres",
          table: "subscriptions",
          rowId: "1",
          reason: "   ",
          retiredAt: new Date(),
        },
      ],
    });
    expect(result.ok).toBe(false);
    expect(result.failures.join("\n")).toMatch(/no reason/);
  });
});
