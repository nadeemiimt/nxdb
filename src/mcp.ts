import type { Rowtruth } from "./rowtruth.js";
import type { RecordPatch, RecordRef } from "./types.js";

export const MCP_PROTOCOL_VERSION = "2026-07-28";
export const MCP_LEGACY_PROTOCOL_VERSION = "2025-11-25";
export const MCP_SERVER_INFO = { name: "rowtruth", version: "0.1.0" };

const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";

export type JsonRpcId = string | number;

export type JsonRpcRequest = {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
};

export type JsonRpcNotification = {
  jsonrpc: "2.0";
  method: string;
  params?: Record<string, unknown>;
};

export type JsonRpcSuccess = {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: Record<string, unknown>;
};

export type JsonRpcError = {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
};

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcError;

export type McpHandleResult =
  | { kind: "response"; message: JsonRpcResponse }
  | { kind: "notification" }
  | { kind: "ignored" };

export type McpSession = {
  /** Set after a legacy initialize handshake on this stdio process. */
  legacy: boolean;
};

type ToolDefinition = {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
};

const RECORD_SCHEMA = {
  type: "object",
  properties: {
    source: { type: "string", description: "Source id. Omit when Rowtruth has one default source." },
    table: { type: "string", description: "Declared table or collection." },
    rowId: { type: "string", description: "Row id in that table." },
  },
  required: ["table", "rowId"],
};

const RECORDS_SCHEMA = {
  description: "One record or a list of records.",
  oneOf: [RECORD_SCHEMA, { type: "array", items: RECORD_SCHEMA, minItems: 1 }],
};

export const MCP_TOOLS: ToolDefinition[] = [
  {
    name: "saveFact",
    title: "Save fact",
    description:
      "Save a fact linked to one or more source records and snapshot the live rows.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string" },
        records: RECORDS_SCHEMA,
      },
      required: ["text", "records"],
    },
    annotations: { readOnlyHint: false, idempotentHint: false },
  },
  {
    name: "saveFacts",
    title: "Save facts",
    description:
      "Save several facts in one memory. A change to one source row retires only the facts tied to that row.",
    inputSchema: {
      type: "object",
      properties: {
        facts: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            properties: {
              text: { type: "string" },
              records: RECORDS_SCHEMA,
            },
            required: ["text", "records"],
          },
        },
      },
      required: ["facts"],
    },
    annotations: { readOnlyHint: false, idempotentHint: false },
  },
  {
    name: "lookupFacts",
    title: "Look up facts",
    description:
      "Live-read the source rows, then return live facts, retired facts, and the live rows. Call this before answering.",
    inputSchema: {
      type: "object",
      properties: { records: RECORDS_SCHEMA },
      required: ["records"],
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "explainRetirement",
    title: "Explain retirement",
    description: "Why a fact or memory was retired. Reloads from the durable log if needed.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "checkFreshness",
    title: "Check freshness",
    description:
      "Live-read the linked rows and report whether they changed, plus the live value. Call this before answering.",
    inputSchema: {
      type: "object",
      properties: { records: RECORDS_SCHEMA },
      required: ["records"],
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "writeRecord",
    title: "Write record",
    description:
      "Update a declared source row and return the new value plus memories retired by that write.",
    inputSchema: {
      type: "object",
      properties: {
        table: { type: "string" },
        rowId: { type: "string" },
        source: { type: "string" },
        patch: {
          type: "object",
          properties: {
            plan: { type: "string" },
            status: { type: "string" },
            fields: { type: "object" },
          },
        },
      },
      required: ["table", "rowId", "patch"],
    },
    annotations: { readOnlyHint: false, idempotentHint: false },
  },
];

export function createMcpSession(): McpSession {
  return { legacy: false };
}

/**
 * Handle one JSON-RPC message. Modern requests must carry per-request _meta.
 * A legacy initialize handshake is accepted so older agent hosts can launch
 * the stdio server.
 */
export async function handleMcpMessage(
  raw: unknown,
  rowtruth: Rowtruth,
  session: McpSession,
): Promise<McpHandleResult> {
  if (!isObject(raw) || raw.jsonrpc !== "2.0" || typeof raw.method !== "string") {
    return {
      kind: "response",
      message: rpcError(undefined, -32600, "Invalid Request"),
    };
  }

  const method = raw.method;
  const params = isObject(raw.params) ? raw.params : {};
  const hasId = "id" in raw && raw.id !== undefined && raw.id !== null;

  if (!hasId) {
    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return { kind: "notification" };
    }
    return { kind: "notification" };
  }

  const id = raw.id as JsonRpcId;
  if (typeof id !== "string" && typeof id !== "number") {
    return {
      kind: "response",
      message: rpcError(undefined, -32600, "Invalid Request"),
    };
  }

  if (method === "initialize") {
    session.legacy = true;
    const requested =
      typeof params.protocolVersion === "string"
        ? params.protocolVersion
        : MCP_LEGACY_PROTOCOL_VERSION;
    return {
      kind: "response",
      message: {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion:
            requested === MCP_PROTOCOL_VERSION
              ? MCP_PROTOCOL_VERSION
              : MCP_LEGACY_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: MCP_SERVER_INFO,
          instructions:
            "Save facts linked to declared rows. Call lookupFacts or checkFreshness before answering. The live read is the backstop.",
        },
      },
    };
  }

  const modern = hasModernMeta(params);
  if (!modern && !session.legacy) {
    return {
      kind: "response",
      message: rpcError(
        id,
        -32602,
        "Invalid params: missing io.modelcontextprotocol/protocolVersion or clientCapabilities",
      ),
    };
  }

  if (modern) {
    const version = String(
      (params._meta as Record<string, unknown>)[META_VERSION],
    );
    if (version !== MCP_PROTOCOL_VERSION) {
      return {
        kind: "response",
        message: rpcError(id, -32022, "Unsupported protocol version", {
          supported: [MCP_PROTOCOL_VERSION],
          requested: version,
        }),
      };
    }
  }

  try {
    if (method === "server/discover") {
      return {
        kind: "response",
        message: success(id, modern, {
          supportedVersions: [MCP_PROTOCOL_VERSION],
          capabilities: { tools: {} },
          instructions:
            "Rowtruth tools save facts linked to source rows, live-read before an answer, and explain retirements.",
          ttlMs: 3_600_000,
          cacheScope: "public",
        }),
      };
    }

    if (method === "tools/list") {
      return {
        kind: "response",
        message: success(id, modern, {
          tools: MCP_TOOLS,
          ttlMs: 300_000,
          cacheScope: "public",
        }),
      };
    }

    if (method === "tools/call") {
      const name = typeof params.name === "string" ? params.name : "";
      const args = isObject(params.arguments) ? params.arguments : {};
      const tool = MCP_TOOLS.find((entry) => entry.name === name);
      if (!tool) {
        return {
          kind: "response",
          message: rpcError(id, -32602, `Unknown tool ${name}`),
        };
      }
      try {
        const value = await callTool(rowtruth, name, args);
        return {
          kind: "response",
          message: success(id, modern, {
            content: [{ type: "text", text: JSON.stringify(value) }],
            isError: false,
          }),
        };
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        return {
          kind: "response",
          message: success(id, modern, {
            content: [{ type: "text", text }],
            isError: true,
          }),
        };
      }
    }

    if (method === "ping") {
      return {
        kind: "response",
        message: success(id, modern, {}),
      };
    }

    return {
      kind: "response",
      message: rpcError(id, -32601, `Method not found: ${method}`),
    };
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    return {
      kind: "response",
      message: rpcError(id, -32603, text),
    };
  }
}

export function modernMeta(): Record<string, unknown> {
  return {
    [META_VERSION]: MCP_PROTOCOL_VERSION,
    "io.modelcontextprotocol/clientInfo": {
      name: "rowtruth-test",
      version: "0.1.0",
    },
    [META_CAPABILITIES]: {},
  };
}

async function callTool(
  rowtruth: Rowtruth,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  switch (name) {
    case "saveFact":
      return rowtruth.saveFact(requiredString(args.text, "text"), asRecords(args.records));
    case "saveFacts": {
      if (!Array.isArray(args.facts) || args.facts.length === 0) {
        throw new Error("facts must be a non-empty list");
      }
      return rowtruth.saveFacts(
        args.facts.map((entry, index) => {
          if (!isObject(entry)) {
            throw new Error(`facts[${index}] must be an object`);
          }
          return {
            text: requiredString(entry.text, `facts[${index}].text`),
            records: asRecords(entry.records),
          };
        }),
      );
    }
    case "lookupFacts":
      return rowtruth.lookupFacts(asRecords(args.records));
    case "explainRetirement":
      return rowtruth.explainRetirement(requiredString(args.id, "id"));
    case "checkFreshness":
      return rowtruth.checkFreshness(asRecords(args.records));
    case "writeRecord":
      return rowtruth.writeRecord(
        requiredString(args.table, "table"),
        requiredString(args.rowId, "rowId"),
        asPatch(args.patch),
        typeof args.source === "string" ? args.source : undefined,
      );
    default:
      throw new Error(`Unknown tool ${name}`);
  }
}

function asRecords(value: unknown): RecordRef | RecordRef[] {
  if (Array.isArray(value)) {
    if (value.length === 0) {
      throw new Error("records must not be empty");
    }
    return value.map((entry, index) => asRecord(entry, `records[${index}]`));
  }
  return asRecord(value, "records");
}

function asRecord(value: unknown, label: string): RecordRef {
  if (!isObject(value)) {
    throw new Error(`${label} must be an object`);
  }
  return {
    source: typeof value.source === "string" ? value.source : undefined,
    table: requiredString(value.table, `${label}.table`),
    rowId: requiredString(value.rowId, `${label}.rowId`),
  };
}

function asPatch(value: unknown): RecordPatch {
  if (!isObject(value)) {
    throw new Error("patch must be an object");
  }
  return {
    plan: typeof value.plan === "string" ? value.plan : undefined,
    status: typeof value.status === "string" ? value.status : undefined,
    fields: isObject(value.fields)
      ? (value.fields as Record<string, unknown>)
      : undefined,
  };
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label} is required`);
  }
  return value;
}

function hasModernMeta(params: Record<string, unknown>): boolean {
  if (!isObject(params._meta)) {
    return false;
  }
  const meta = params._meta;
  return (
    typeof meta[META_VERSION] === "string" &&
    isObject(meta[META_CAPABILITIES])
  );
}

function success(
  id: JsonRpcId,
  modern: boolean,
  result: Record<string, unknown>,
): JsonRpcSuccess {
  if (!modern) {
    return { jsonrpc: "2.0", id, result };
  }
  return {
    jsonrpc: "2.0",
    id,
    result: {
      resultType: "complete",
      ...result,
      _meta: {
        [META_SERVER_INFO]: MCP_SERVER_INFO,
      },
    },
  };
}

function rpcError(
  id: JsonRpcId | undefined,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcError {
  return {
    jsonrpc: "2.0",
    ...(id !== undefined ? { id } : {}),
    error: data === undefined ? { code, message } : { code, message, data },
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
