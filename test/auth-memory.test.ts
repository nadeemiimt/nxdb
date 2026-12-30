import { createServer } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handleMemoryApi } from "../src/http-api.js";
import { Rowtruth } from "../src/rowtruth.js";
import { FakeAdapter } from "./fake-adapter.js";

describe("database credential auth", () => {
  const adapter = new FakeAdapter();
  const credentials = { user: "ubuntu", password: "ubuntu" };
  const rowtruth = new Rowtruth({
    adapter,
    requireDatabaseCredentials: true,
    databaseCredentials: credentials,
  });
  const server = createServer((req, res) => {
    void handleMemoryApi(req, res, rowtruth, {
      requireDatabaseCredentials: true,
      databaseCredentials: credentials,
    }).then((handled) => {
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
      throw new Error("auth test server did not bind");
    }
    base = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  it("rejects library calls that omit the database credentials", async () => {
    await expect(
      rowtruth.saveFact("monthly", { table: "subscriptions", rowId }),
    ).rejects.toThrow(/credentials required/i);
    const saved = await rowtruth.withCredentials(credentials, () =>
      rowtruth.saveFact("monthly", { table: "subscriptions", rowId }),
    );
    expect(saved.status).toBe("active");
  });

  it("rejects HTTP requests that omit or mistype the database credentials", async () => {
    const missing = await fetch(`${base}/v1/lookupFacts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ records: { table: "subscriptions", rowId } }),
    });
    expect(missing.status).toBe(401);

    const wrong = await fetch(`${base}/v1/lookupFacts`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Basic ${Buffer.from("ubuntu:wrong").toString("base64")}`,
      },
      body: JSON.stringify({ records: { table: "subscriptions", rowId } }),
    });
    expect(wrong.status).toBe(401);

    const ok = await fetch(`${base}/v1/lookupFacts`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Basic ${Buffer.from("ubuntu:ubuntu").toString("base64")}`,
      },
      body: JSON.stringify({ records: { table: "subscriptions", rowId } }),
    });
    expect(ok.status).toBe(200);
  });
});

describe("bounded process memory", () => {
  it("keeps only the configured number of active facts in RAM", async () => {
    const adapter = new FakeAdapter();
    const rowtruth = new Rowtruth({
      adapter,
      memoryLimits: { maxActiveFacts: 2, maxRetiredFacts: 1, maxLastReads: 2 },
    });
    const acme = await adapter.insert("acme", "monthly");
    await rowtruth.catchUp();
    for (let i = 0; i < 5; i += 1) {
      await rowtruth.saveFact(`fact ${i}`, {
        table: "subscriptions",
        rowId: String(acme.id),
      });
    }
    expect(rowtruth.workingSetSize().activeFacts).toBeLessThanOrEqual(2);
    expect(rowtruth.workingSetSize().facts).toBeLessThanOrEqual(3);
  });
});
