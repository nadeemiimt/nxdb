import { describe, expect, it } from "vitest";
import { AgentMemoryTool } from "../src/agent-tools.js";
import { MemoryStore } from "../src/memory-store.js";
import { looksLikeTransactionPooler, listenUrlFor } from "../src/pool.js";
import { Rowtruth } from "../src/rowtruth.js";
import { FakeAdapter } from "./fake-adapter.js";

describe("source-qualified links", () => {
  it("names the source on every stored link", async () => {
    const postgres = new FakeAdapter({ sourceId: "billing", kind: "postgres" });
    const mongo = new FakeAdapter({
      sourceId: "profiles",
      kind: "mongodb",
      feedCanLag: false,
    });
    const rowtruth = new Rowtruth({
      sources: [
        { id: "billing", adapter: postgres },
        { id: "profiles", adapter: mongo },
      ],
    });
    const acme = await postgres.insert("acme", "monthly");
    await mongo.declareTable("profiles");
    await mongo.insertGeneric("profiles", "p1", { tier: "gold" });

    const memory = await rowtruth.saveFact("acme billing and profile", [
      { source: "billing", table: "subscriptions", rowId: String(acme.id) },
      { source: "profiles", table: "profiles", rowId: "p1" },
    ]);

    expect(memory.facts[0]?.links).toEqual([
      { source: "billing", table: "subscriptions", rowId: String(acme.id) },
      { source: "profiles", table: "profiles", rowId: "p1" },
    ]);
  });

  it("refuses to read a table that was not declared", async () => {
    const adapter = new FakeAdapter();
    const rowtruth = new Rowtruth({ adapter });
    await adapter.insert("acme", "monthly");
    await expect(rowtruth.liveRead("invoices", "1")).rejects.toThrow(
      /not declared/,
    );
  });
});

describe("one memory watching several sources", () => {
  it("retires only facts tied to the changed source row", async () => {
    const billing = new FakeAdapter({ sourceId: "billing", kind: "postgres" });
    const warehouse = new FakeAdapter({
      sourceId: "warehouse",
      kind: "cassandra",
    });
    const rowtruth = new Rowtruth({
      sources: [
        { id: "billing", adapter: billing },
        { id: "warehouse", adapter: warehouse },
      ],
    });
    const tool = new AgentMemoryTool(rowtruth);
    const acme = await billing.insert("acme", "monthly");
    const stock = await warehouse.insert("acme", "monthly");
    await rowtruth.catchUp();

    const memory = await tool.saveFacts([
      {
        text: "Billing says acme is monthly",
        records: {
          source: "billing",
          table: "subscriptions",
          rowId: String(acme.id),
        },
      },
      {
        text: "Warehouse says acme is monthly",
        records: {
          source: "warehouse",
          table: "subscriptions",
          rowId: String(stock.id),
        },
      },
    ]);

    await billing.updateRecord("subscriptions", String(acme.id), {
      plan: "annual",
    });
    const lookup = await tool.lookupFacts([
      {
        source: "billing",
        table: "subscriptions",
        rowId: String(acme.id),
      },
      {
        source: "warehouse",
        table: "subscriptions",
        rowId: String(stock.id),
      },
    ]);

    expect(memory.facts).toHaveLength(2);
    expect(lookup.retiredFacts.map((fact) => fact.text)).toEqual([
      "Billing says acme is monthly",
    ]);
    expect(lookup.liveFacts.map((fact) => fact.text)).toEqual([
      "Warehouse says acme is monthly",
    ]);
    expect(lookup.records[0]?.source).toBe("billing");
    expect(lookup.records[1]?.source).toBe("warehouse");
    expect(lookup.records[0]?.row?.plan).toBe("annual");
    expect(lookup.records[1]?.row?.plan).toBe("monthly");
  });
});

describe("freshness names the source", () => {
  it("reports source, read time, and whether the feed can lag", async () => {
    const adapter = new FakeAdapter({
      sourceId: "ledger",
      kind: "sqlserver",
    });
    const rowtruth = new Rowtruth({ adapter });
    const acme = await adapter.insert("acme", "monthly");
    await rowtruth.saveFact("Customer acme is on the monthly plan", {
      table: "subscriptions",
      rowId: String(acme.id),
    });

    const freshness = await rowtruth.checkFreshness({
      table: "subscriptions",
      rowId: String(acme.id),
    });

    expect(freshness.records[0]?.source).toBe("ledger");
    expect(freshness.records[0]?.feedCanLag).toBe(true);
    expect(freshness.records[0]?.readAt).toBeInstanceOf(Date);
    expect(freshness.records[0]?.live?.plan).toBe("monthly");
  });

  it("lets the live value win when a lagging feed has not retired the fact", async () => {
    const adapter = new FakeAdapter({
      sourceId: "ledger",
      kind: "cassandra",
    });
    const rowtruth = new Rowtruth({ adapter });
    const acme = await adapter.insert("acme", "monthly");
    await rowtruth.saveFact("Customer acme is on the monthly plan", {
      table: "subscriptions",
      rowId: String(acme.id),
    });
    await adapter.updateWithoutChangeLog(String(acme.id), { plan: "annual" });

    const freshness = await rowtruth.checkFreshness({
      table: "subscriptions",
      rowId: String(acme.id),
    });
    expect(freshness.changed).toBe(true);
    expect(freshness.records[0]?.live?.plan).toBe("annual");
    expect(freshness.records[0]?.source).toBe("ledger");
  });
});

describe("tenant scope", () => {
  it("hides another tenant's facts", async () => {
    const adapter = new FakeAdapter();
    const store = new MemoryStore({ defaultSource: "postgres" });
    const rowtruth = new Rowtruth({ adapter, store });
    const acme = await adapter.insert("acme", "monthly");
    await rowtruth.catchUp();

    rowtruth.setScope({ tenantId: "t1", userId: "u1" });
    await rowtruth.saveFact("tenant one fact", {
      table: "subscriptions",
      rowId: String(acme.id),
    });

    rowtruth.setScope({ tenantId: "t2", userId: "u2" });
    const lookup = await rowtruth.lookupFacts({
      table: "subscriptions",
      rowId: String(acme.id),
    });
    expect(lookup.liveFacts).toHaveLength(0);

    rowtruth.setScope({ tenantId: "t1", userId: "u1" });
    const again = await rowtruth.lookupFacts({
      table: "subscriptions",
      rowId: String(acme.id),
    });
    expect(again.liveFacts).toHaveLength(1);
  });
});

describe("retirement notice", () => {
  it("emits fact id, row, reason, and time", async () => {
    const notices: Array<Record<string, unknown>> = [];
    const adapter = new FakeAdapter();
    const rowtruth = new Rowtruth({
      adapter,
      onRetirement: (notice) => {
        notices.push({
          factId: notice.factId,
          source: notice.source,
          table: notice.table,
          rowId: notice.rowId,
          reason: notice.reason,
          retiredAt: notice.retiredAt,
        });
      },
    });
    const acme = await adapter.insert("acme", "monthly");
    await rowtruth.catchUp();
    const memory = await rowtruth.saveFact("Customer acme is on the monthly plan", {
      table: "subscriptions",
      rowId: String(acme.id),
    });
    await adapter.updateRecord("subscriptions", String(acme.id), {
      plan: "annual",
    });
    await rowtruth.lookupFacts({
      table: "subscriptions",
      rowId: String(acme.id),
    });

    expect(notices).toHaveLength(1);
    expect(notices[0]?.factId).toBe(memory.facts[0]?.id);
    expect(notices[0]?.table).toBe("subscriptions");
    expect(notices[0]?.rowId).toBe(String(acme.id));
    expect(String(notices[0]?.reason)).toMatch(/plan monthly → annual/);
    expect(notices[0]?.retiredAt).toBeInstanceOf(Date);
  });
});

describe("pooling-safe listen URLs", () => {
  it("treats port 6543 as a transaction pooler", () => {
    expect(
      looksLikeTransactionPooler(
        "postgres://ubuntu:ubuntu@127.0.0.1:6543/postgres",
      ),
    ).toBe(true);
    expect(
      listenUrlFor({
        connectionString: "postgres://ubuntu:ubuntu@127.0.0.1:6543/postgres",
        listenConnectionString:
          "postgres://ubuntu:ubuntu@127.0.0.1:5432/postgres",
      }),
    ).toBe("postgres://ubuntu:ubuntu@127.0.0.1:5432/postgres");
  });

  it("refuses LISTEN on a transaction pooler without a session URL", () => {
    expect(() =>
      listenUrlFor({
        connectionString: "postgres://ubuntu:ubuntu@127.0.0.1:6543/postgres",
      }),
    ).toThrow(/session or direct/);
  });
});
