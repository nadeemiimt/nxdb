import { describe, expect, it } from "vitest";
import { MemoryOnlyAgent } from "../src/naive-agent.js";
import { MemoryStore } from "../src/memory-store.js";

describe("memory-only agent", () => {
  it("answers from stored memory and does not report a live plan", () => {
    const store = new MemoryStore();
    store.remember("Customer acme is on the monthly plan", [
      { table: "subscriptions", rowId: "1" },
    ]);

    const agent = new MemoryOnlyAgent(store);
    const answer = agent.askAboutPlan("acme");

    expect(answer.answer).toMatch(/\bmonthly\b/i);
    expect(answer.livePlan).toBeNull();
    expect(answer.usedMemoryIds).toHaveLength(1);
    expect(answer.retiredMemories).toEqual([]);
  });

  it("keeps the old plan after the memory would have been stale", () => {
    const store = new MemoryStore();
    store.remember("Customer acme is on the monthly plan", [
      { table: "subscriptions", rowId: "1" },
    ]);

    const agent = new MemoryOnlyAgent(store);
    const answer = agent.askAboutPlan(
      "acme",
      "What plan is customer acme on?",
    );

    expect(answer.answer).toBe("Customer acme is on the monthly plan.");
  });
});
