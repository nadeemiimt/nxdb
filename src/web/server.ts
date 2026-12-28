import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { DemoSession, isDemoPlan } from "../demo-session.js";
import { createPool, databaseUrl, pingDatabase } from "../db.js";

const PORT = Number(process.env.PORT?.trim() || "3847");
const PUBLIC_DIR = fileURLToPath(new URL("../../public", import.meta.url));
const MAX_BODY_BYTES = 8_192;

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

async function main(): Promise<void> {
  const connectionString = databaseUrl();
  const pool = createPool(connectionString);

  if (!(await pingDatabase(pool))) {
    console.error(
      `Cannot reach Postgres at ${connectionString}. Set DATABASE_URL to a local database and retry.`,
    );
    process.exitCode = 1;
    await pool.end();
    return;
  }

  const session = new DemoSession(pool, connectionString);
  await session.start();

  const server = createServer((req, res) => {
    void handle(req, res, session);
  });

  server.listen(PORT, "0.0.0.0", () => {
    console.log(`Rowtruth demo: http://127.0.0.1:${PORT}`);
  });

  const shutdown = async () => {
    server.close();
    await session.stop();
    await pool.end();
    process.exit(0);
  };
  process.on("SIGINT", () => {
    void shutdown();
  });
  process.on("SIGTERM", () => {
    void shutdown();
  });
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  session: DemoSession,
): Promise<void> {
  try {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);

    if (req.method === "GET" && url.pathname === "/api/state") {
      sendJson(res, 200, await session.getState());
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/plan") {
      const body = await readJson(req);
      const plan = typeof body.plan === "string" ? body.plan : "";
      if (!isDemoPlan(plan.trim().toLowerCase())) {
        sendJson(res, 400, { error: "Plan must be monthly or annual." });
        return;
      }
      sendJson(res, 200, await session.changePlan(plan));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/ask") {
      const body = await readJson(req);
      const question = typeof body.question === "string" ? body.question : "";
      const mode = body.mode;
      if (mode !== "off" && mode !== "on" && mode !== "compare") {
        sendJson(res, 400, { error: "Mode must be off, on, or compare." });
        return;
      }
      if (question.length > 500) {
        sendJson(res, 400, { error: "Question is too long." });
        return;
      }
      sendJson(res, 200, await session.ask(question, mode));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/reset") {
      sendJson(res, 200, await session.reset());
      return;
    }

    if (req.method === "GET") {
      await serveStatic(url.pathname, res);
      return;
    }

    sendJson(res, 405, { error: "Method not allowed." });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unexpected error";
    sendJson(res, 500, { error: message });
  }
}

async function serveStatic(pathname: string, res: ServerResponse): Promise<void> {
  const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const filePath = resolve(PUBLIC_DIR, relative);
  const publicRoot = resolve(PUBLIC_DIR);
  if (filePath !== publicRoot && !filePath.startsWith(publicRoot + sep)) {
    sendJson(res, 403, { error: "Forbidden." });
    return;
  }

  try {
    const data = await readFile(filePath);
    const type = MIME[extname(filePath)] ?? "application/octet-stream";
    res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store" });
    res.end(data);
  } catch {
    sendJson(res, 404, { error: "Not found." });
  }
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

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
