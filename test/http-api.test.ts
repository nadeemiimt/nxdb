import { createServer } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handleMemoryApi } from "../src/http-api.js";
import { Rowtruth } from "../src/rowtruth.js";
import { FakeAdapter } from "./fake-adapter.js";

describe("memory HTTP API", () => {
  const adapter = new FakeAdapter();
  const rowtruth = new Rowtruth({ adapter });
  const server = createServer((req, res) => {
    void handleMemoryApi(req, res, rowtruth).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
  });
  let base = "";
  let rowId = "";

  beforeAll(async () => {
    const acme = await adapter.insert("acme", "monthly");
    await rowtruth.catchUp();
    rowId = String(acme.id);
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("HTTP API test server did not bind");
    }
    base = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  it("saves, looks up, and checks freshness through /v1", async () => {
    const saved = (await post("/v1/saveFact", {
      text: "Customer acme is on the monthly plan",
      records: { table: "subscriptions", rowId },
    })) as { status: string };
    expect(saved.status).toBe("active");

    const lookup = (await post("/v1/lookupFacts", {
      records: { table: "subscriptions", rowId },
    })) as {
      liveFacts: unknown[];
      records: Array<{ source: string; row: { plan: string } }>;
    };
    expect(lookup.liveFacts).toHaveLength(1);
    expect(lookup.records[0]?.source).toBe("postgres");
    expect(lookup.records[0]?.row.plan).toBe("monthly");

    const freshness = (await post("/v1/checkFreshness", {
      records: { table: "subscriptions", rowId },
    })) as {
      records: Array<{ feedCanLag: boolean; readAt: string }>;
    };
    expect(freshness.records[0]?.feedCanLag).toBe(false);
    expect(freshness.records[0]?.readAt).toBeTruthy();
  });

  it("does not expose a generated source-table REST path", async () => {
    const response = await fetch(`${base}/v1/subscriptions`);
    expect(response.status).toBe(404);
  });

  async function post(path: string, body: unknown) {
    const response = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return response.json();
  }
});
