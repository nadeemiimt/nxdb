import type { IncomingMessage, ServerResponse } from "node:http";
import {
  credentialsMatch,
  parseBasicAuth,
  type DatabaseCredentials,
} from "./credentials.js";
import type { Rowtruth } from "./rowtruth.js";
import type { RecordPatch, RecordRef } from "./types.js";

const MAX_BODY_BYTES = 16_384;

export type MemoryApiOptions = {
  /**
   * When true, /v1 requests must send the database user and password as HTTP
   * Basic credentials. The web demo leaves this off for local use.
   */
  requireDatabaseCredentials?: boolean;
  databaseCredentials?: DatabaseCredentials;
};

/**
 * Small HTTP API for the six agent calls. Does not auto-generate REST or
 * GraphQL over source tables.
 */
export async function handleMemoryApi(
  req: IncomingMessage,
  res: ServerResponse,
  rowtruth: Rowtruth,
  options: MemoryApiOptions = {},
): Promise<boolean> {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
  if (!url.pathname.startsWith("/v1/")) {
    return false;
  }

  const requireAuth = options.requireDatabaseCredentials === true;
  const expected = options.databaseCredentials;
  const given = parseBasicAuth(req.headers.authorization);

  if (requireAuth) {
    if (!expected?.user || !credentialsMatch(expected, given)) {
      sendJson(res, 401, { error: "Database credentials required." });
      return true;
    }
  }

  const run = async (): Promise<void> => {
    try {
      if (req.method === "POST" && url.pathname === "/v1/saveFact") {
        const body = await readJson(req);
        applyScope(rowtruth, body);
        const memory = await rowtruth.saveFact(
          String(body.text ?? ""),
          readRecords(body.records ?? body.record),
        );
        sendJson(res, 200, memory);
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/saveFacts") {
        const body = await readJson(req);
        applyScope(rowtruth, body);
        const facts = Array.isArray(body.facts) ? body.facts : [];
        const memory = await rowtruth.saveFacts(
          facts.map((fact) => {
            const entry = fact as Record<string, unknown>;
            return {
              text: String(entry.text ?? ""),
              records: readRecords(entry.records ?? entry.record),
            };
          }),
        );
        sendJson(res, 200, memory);
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/lookupFacts") {
        const body = await readJson(req);
        applyScope(rowtruth, body);
        sendJson(
          res,
          200,
          await rowtruth.lookupFacts(readRecords(body.records ?? body.record)),
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/explainRetirement") {
        const body = await readJson(req);
        applyScope(rowtruth, body);
        sendJson(res, 200, await rowtruth.explainRetirement(String(body.id ?? "")));
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/checkFreshness") {
        const body = await readJson(req);
        applyScope(rowtruth, body);
        sendJson(
          res,
          200,
          await rowtruth.checkFreshness(readRecords(body.records ?? body.record)),
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/writeRecord") {
        const body = await readJson(req);
        applyScope(rowtruth, body);
        const patch = (body.patch ?? {}) as RecordPatch;
        sendJson(
          res,
          200,
          await rowtruth.writeRecord(
            String(body.table ?? ""),
            String(body.rowId ?? ""),
            patch,
            typeof body.source === "string" ? body.source : undefined,
          ),
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/wakeup") {
        sendJson(res, 200, { retirements: await rowtruth.wakeUp() });
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/operator") {
        sendJson(res, 200, rowtruth.operatorView());
        return;
      }

      sendJson(res, 404, { error: "Unknown memory API path." });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unexpected error";
      const status = /credentials required/i.test(message) ? 401 : 400;
      sendJson(res, status, { error: message });
    }
  };

  if (requireAuth && given) {
    await rowtruth.withCredentials(given, run);
  } else {
    await run();
  }
  return true;
}

function applyScope(rowtruth: Rowtruth, body: Record<string, unknown>): void {
  const tenantId =
    typeof body.tenantId === "string" ? body.tenantId : undefined;
  const userId = typeof body.userId === "string" ? body.userId : undefined;
  if (tenantId || userId) {
    rowtruth.setScope({ tenantId, userId });
  }
}

function readRecords(value: unknown): RecordRef | RecordRef[] {
  if (Array.isArray(value)) {
    return value.map(readRecord);
  }
  return readRecord(value);
}

function readRecord(value: unknown): RecordRef {
  if (!value || typeof value !== "object") {
    throw new Error("A record needs source, table, and rowId");
  }
  const record = value as Record<string, unknown>;
  return {
    source: typeof record.source === "string" ? record.source : undefined,
    table: String(record.table ?? ""),
    rowId: String(record.rowId ?? ""),
  };
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_BODY_BYTES) {
      throw new Error("Request body is too large.");
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) {
    return {};
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("JSON object required.");
  }
  return parsed as Record<string, unknown>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(payload);
}
