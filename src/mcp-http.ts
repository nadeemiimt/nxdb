import type { IncomingMessage, ServerResponse } from "node:http";
import {
  handleMcpMessage,
  MCP_PROTOCOL_VERSION,
  type McpSession,
} from "./mcp.js";
import type { Rowtruth } from "./rowtruth.js";

const MAX_BODY_BYTES = 65_536;

/**
 * Streamable HTTP MCP endpoint for protocol 2026-07-28.
 * One POST carries one JSON-RPC request. Replies are a single JSON object.
 */
export async function handleMcpHttp(
  req: IncomingMessage,
  res: ServerResponse,
  rowtruth: Rowtruth,
  session: McpSession,
): Promise<boolean> {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
  if (url.pathname !== "/mcp") {
    return false;
  }

  if (!originAllowed(req)) {
    sendJson(res, 403, {
      jsonrpc: "2.0",
      error: { code: -32600, message: "Origin not allowed" },
    });
    return true;
  }

  if (req.method !== "POST") {
    res.writeHead(405, { Allow: "POST" });
    res.end();
    return true;
  }

  let body: unknown;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    sendJson(res, 400, {
      jsonrpc: "2.0",
      error: { code: -32700, message: "Parse error" },
    });
    return true;
  }

  if (!isObject(body) || typeof body.method !== "string") {
    sendJson(res, 400, {
      jsonrpc: "2.0",
      error: { code: -32600, message: "Invalid Request" },
    });
    return true;
  }

  const headerVersion = headerValue(req.headers["mcp-protocol-version"]);
  const metaVersion = metaProtocolVersion(body);
  if (!headerVersion) {
    sendJson(res, 400, {
      jsonrpc: "2.0",
      id: body.id,
      error: {
        code: -32602,
        message: "Missing MCP-Protocol-Version header",
      },
    });
    return true;
  }
  if (metaVersion && headerVersion !== metaVersion) {
    sendJson(res, 400, {
      jsonrpc: "2.0",
      id: body.id,
      error: {
        code: -32020,
        message: "Header mismatch",
        data: { header: headerVersion, body: metaVersion },
      },
    });
    return true;
  }
  if (headerVersion !== MCP_PROTOCOL_VERSION) {
    sendJson(res, 400, {
      jsonrpc: "2.0",
      id: body.id,
      error: {
        code: -32022,
        message: "Unsupported protocol version",
        data: { supported: [MCP_PROTOCOL_VERSION], requested: headerVersion },
      },
    });
    return true;
  }

  const headerMethod = headerValue(req.headers["mcp-method"]);
  if (!headerMethod || headerMethod !== body.method) {
    sendJson(res, 400, {
      jsonrpc: "2.0",
      id: body.id,
      error: {
        code: -32020,
        message: "Header mismatch",
        data: { header: headerMethod ?? null, body: body.method },
      },
    });
    return true;
  }

  if (body.method === "tools/call") {
    const name =
      isObject(body.params) && typeof body.params.name === "string"
        ? body.params.name
        : "";
    const headerName = decodeHeaderName(headerValue(req.headers["mcp-name"]));
    if (!headerName || headerName !== name) {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        id: body.id,
        error: {
          code: -32020,
          message: "Header mismatch",
          data: { header: headerName ?? null, body: name },
        },
      });
      return true;
    }
  }

  const handled = await handleMcpMessage(body, rowtruth, session);
  if (handled.kind !== "response") {
    res.writeHead(202);
    res.end();
    return true;
  }

  const status =
    "error" in handled.message && handled.message.error.code === -32601
      ? 404
      : "error" in handled.message &&
          (handled.message.error.code === -32602 ||
            handled.message.error.code === -32022)
        ? 400
        : 200;
  sendJson(res, status, handled.message);
  return true;
}

function originAllowed(req: IncomingMessage): boolean {
  const origin = headerValue(req.headers.origin);
  if (!origin) {
    return true;
  }
  try {
    const parsed = new URL(origin);
    return (
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "::1"
    );
  } catch {
    return false;
  }
}

function metaProtocolVersion(body: Record<string, unknown>): string | undefined {
  if (!isObject(body.params) || !isObject(body.params._meta)) {
    return undefined;
  }
  const value = body.params._meta["io.modelcontextprotocol/protocolVersion"];
  return typeof value === "string" ? value : undefined;
}

function decodeHeaderName(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  if (value.startsWith("=?base64?") && value.endsWith("?=")) {
    const encoded = value.slice("=?base64?".length, -2);
    return Buffer.from(encoded, "base64").toString("utf8");
  }
  return value;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) {
    return value[0];
  }
  return value;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      throw new Error("Request body too large");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
