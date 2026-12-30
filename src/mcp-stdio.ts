import { createInterface } from "node:readline";
import {
  createMcpSession,
  handleMcpMessage,
  type McpSession,
} from "./mcp.js";
import type { Rowtruth } from "./rowtruth.js";

/**
 * stdio transport: newline-delimited JSON-RPC on stdin/stdout.
 * stdout carries only MCP messages. Logs go to stderr.
 */
export async function runMcpStdio(rowtruth: Rowtruth): Promise<void> {
  const session: McpSession = createMcpSession();
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

  const shutdown = () => {
    lines.close();
  };
  process.stdin.on("end", shutdown);

  for await (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeMessage({
        jsonrpc: "2.0",
        error: { code: -32700, message: "Parse error" },
      });
      continue;
    }
    const handled = await handleMcpMessage(parsed, rowtruth, session);
    if (handled.kind === "response") {
      writeMessage(handled.message);
    }
  }
}

function writeMessage(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}
