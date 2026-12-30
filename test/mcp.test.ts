import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMcpSession,
  handleMcpMessage,
  MCP_PROTOCOL_VERSION,
  modernMeta,
} from "../src/mcp.js";
import { Rowtruth } from "../src/rowtruth.js";
import { FakeAdapter } from "./fake-adapter.js";

const root = new URL("..", import.meta.url).pathname;

describe("MCP tools", () => {
  it("lists tools and calls saveFact", async () => {
    const adapter = new FakeAdapter();
    const rowtruth = new Rowtruth({ adapter });
    const acme = await adapter.insert("acme", "monthly");
    await rowtruth.catchUp();
    const session = createMcpSession();

    const listed = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: { _meta: modernMeta() },
      },
      rowtruth,
      session,
    );
    expect(listed.kind).toBe("response");
    if (listed.kind !== "response" || !("result" in listed.message)) {
      throw new Error("tools/list did not return a result");
    }
    const tools = listed.message.result.tools as Array<{ name: string }>;
    expect(tools.map((tool) => tool.name)).toEqual([
      "saveFact",
      "saveFacts",
      "lookupFacts",
      "explainRetirement",
      "checkFreshness",
      "writeRecord",
    ]);
    expect(listed.message.result.resultType).toBe("complete");

    const called = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "saveFact",
          arguments: {
            text: "Customer acme is on the monthly plan",
            records: { table: "subscriptions", rowId: String(acme.id) },
          },
          _meta: modernMeta(),
        },
      },
      rowtruth,
      session,
    );
    expect(called.kind).toBe("response");
    if (called.kind !== "response" || !("result" in called.message)) {
      throw new Error("tools/call did not return a result");
    }
    expect(called.message.result.isError).toBe(false);
    const content = called.message.result.content as Array<{ text: string }>;
    expect(content[0]?.text).toMatch(/monthly plan/);
  });

  it("discovers protocol 2026-07-28 and rejects a missing _meta", async () => {
    const adapter = new FakeAdapter();
    const rowtruth = new Rowtruth({ adapter });
    const session = createMcpSession();

    const discovered = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: "discover-1",
        method: "server/discover",
        params: { _meta: modernMeta() },
      },
      rowtruth,
      session,
    );
    expect(discovered.kind).toBe("response");
    if (discovered.kind !== "response" || !("result" in discovered.message)) {
      throw new Error("discover did not return a result");
    }
    expect(discovered.message.result.supportedVersions).toEqual([
      MCP_PROTOCOL_VERSION,
    ]);

    const missing = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/list",
        params: {},
      },
      rowtruth,
      session,
    );
    expect(missing.kind).toBe("response");
    if (missing.kind !== "response" || !("error" in missing.message)) {
      throw new Error("missing _meta should fail");
    }
    expect(missing.message.error.code).toBe(-32602);
  });
});

describe("MCP stdio transport", () => {
  let child: ChildProcess | undefined;

  afterEach(() => {
    if (child && !child.killed) {
      child.kill("SIGTERM");
    }
    child = undefined;
  });

  it("lists tools and calls one over stdio", async () => {
    child = spawn(join(root, "node_modules/.bin/tsx"), ["test/mcp-stdio-server.ts"], {
      cwd: root,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout = child.stdout;
    const stdin = child.stdin;
    if (!stdout || !stdin) {
      throw new Error("stdio pipes missing");
    }

    const lines = createInterface({ input: stdout, crlfDelay: Infinity });
    const pending: Array<(line: string) => void> = [];
    lines.on("line", (line) => {
      pending.shift()?.(line);
    });

    const read = () =>
      new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("stdio timeout")), 10_000);
        pending.push((line) => {
          clearTimeout(timer);
          resolve(line);
        });
      });

    const send = (message: unknown) => {
      stdin.write(`${JSON.stringify(message)}\n`);
    };

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "server/discover",
      params: { _meta: modernMeta() },
    });
    const discover = JSON.parse(await read()) as {
      result?: { supportedVersions?: string[] };
    };
    expect(discover.result?.supportedVersions).toEqual([MCP_PROTOCOL_VERSION]);

    send({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: { _meta: modernMeta() },
    });
    const listed = JSON.parse(await read()) as {
      result?: { tools?: Array<{ name: string }> };
    };
    expect(listed.result?.tools?.some((tool) => tool.name === "lookupFacts")).toBe(
      true,
    );

    send({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "saveFact",
        arguments: {
          text: "Customer acme is on the monthly plan",
          records: { table: "subscriptions", rowId: "1" },
        },
        _meta: modernMeta(),
      },
    });
    const called = JSON.parse(await read()) as {
      result?: { isError?: boolean; content?: Array<{ text: string }> };
    };
    expect(called.result?.isError).toBe(false);
    expect(called.result?.content?.[0]?.text).toMatch(/monthly plan/);
    lines.close();
  });
});
