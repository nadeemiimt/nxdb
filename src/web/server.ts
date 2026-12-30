import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDemoDatabase } from "../demo-backend.js";
import { DemoHub } from "../demo-hub.js";
import { isDemoCustomer, isDemoPlan } from "../demo-session.js";
import { createPool, databaseUrl } from "../db.js";
import { handleMemoryApi } from "../http-api.js";

const PORT = readPort(process.env.PORT);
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
  const hub = new DemoHub(pool, connectionString);
  console.log(`Starting Rowtruth demo on port ${PORT}...`);
  await hub.start();

  const server = createServer((req, res) => {
    void handle(req, res, hub);
  });

  await listen(server, PORT);
  console.log(`Rowtruth demo: http://127.0.0.1:${PORT}`);

  const shutdown = async () => {
    server.close();
    await hub.stop();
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
  hub: DemoHub,
): Promise<void> {
  try {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);

    const apiRowtruth = hub.memoryApi();
    if (apiRowtruth && (await handleMemoryApi(req, res, apiRowtruth))) {
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/databases") {
      sendJson(res, 200, { databases: await hub.listDatabases() });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/state") {
      sendJson(res, 200, await hub.getState());
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/operator") {
      sendJson(res, 200, await hub.operatorView());
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/multi") {
      sendJson(res, 200, hub.multiState());
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/multi/fact") {
      sendJson(res, 200, await hub.saveMultiSourceFact());
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/multi/lookup") {
      sendJson(res, 200, await hub.lookupMultiSource());
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/multi/plan") {
      const body = await readJson(req);
      const source = typeof body.source === "string" ? body.source : "";
      const plan = typeof body.plan === "string" ? body.plan : "";
      if (!isDemoDatabase(source)) {
        sendJson(res, 400, {
          error: "Source must be postgres, mongodb, sqlserver, or cassandra.",
        });
        return;
      }
      if (!isDemoPlan(plan.trim().toLowerCase())) {
        sendJson(res, 400, { error: "Plan must be monthly or annual." });
        return;
      }
      sendJson(res, 200, await hub.changeMultiSourcePlan(source, plan));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/database") {
      const body = await readJson(req);
      const database = typeof body.database === "string" ? body.database : "";
      if (!isDemoDatabase(database)) {
        sendJson(res, 400, {
          error: "Database must be postgres, mongodb, sqlserver, or cassandra.",
        });
        return;
      }
      sendJson(res, 200, await hub.select(database));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/plan") {
      const body = await readJson(req);
      const plan = typeof body.plan === "string" ? body.plan : "";
      const customer =
        typeof body.customer === "string" ? body.customer.trim().toLowerCase() : "acme";
      if (!isDemoPlan(plan.trim().toLowerCase())) {
        sendJson(res, 400, { error: "Plan must be monthly or annual." });
        return;
      }
      if (!isDemoCustomer(customer)) {
        sendJson(res, 400, { error: "Customer must be acme or beta." });
        return;
      }
      sendJson(res, 200, await hub.changePlan(plan, customer));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/fact") {
      const body = await readJson(req);
      const text = typeof body.text === "string" ? body.text : "";
      const customers = readCustomers(body.customers);
      if (!customers) {
        sendJson(res, 400, { error: "customers must be acme, beta, or both." });
        return;
      }
      if (text.length > 500) {
        sendJson(res, 400, { error: "Fact text is too long." });
        return;
      }
      sendJson(res, 200, await hub.saveFact(text, customers));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/fact/multi") {
      sendJson(res, 200, await hub.saveTwoRowMemory());
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/lookup") {
      const body = await readJson(req);
      const customers = readCustomers(body.customers);
      if (!customers) {
        sendJson(res, 400, { error: "customers must be acme, beta, or both." });
        return;
      }
      sendJson(res, 200, await hub.lookupFacts(customers));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/freshness") {
      const body = await readJson(req);
      const customers = readCustomers(body.customers);
      if (!customers) {
        sendJson(res, 400, { error: "customers must be acme, beta, or both." });
        return;
      }
      sendJson(res, 200, await hub.checkFreshness(customers));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/write") {
      const body = await readJson(req);
      const plan = typeof body.plan === "string" ? body.plan : "";
      const customer =
        typeof body.customer === "string" ? body.customer.trim().toLowerCase() : "";
      if (!isDemoPlan(plan.trim().toLowerCase())) {
        sendJson(res, 400, { error: "Plan must be monthly or annual." });
        return;
      }
      if (!isDemoCustomer(customer)) {
        sendJson(res, 400, { error: "Customer must be acme or beta." });
        return;
      }
      sendJson(res, 200, await hub.writePlan(customer, plan));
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
      sendJson(res, 200, await hub.ask(question, mode));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/reset") {
      sendJson(res, 200, await hub.reset());
      return;
    }

    if (req.method === "GET") {
      await serveStatic(url.pathname, res);
      return;
    }

    sendJson(res, 405, { error: "Method not allowed." });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unexpected error";
    const status = /not running/i.test(message) ? 503 : 500;
    sendJson(res, status, { error: message });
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

function readCustomers(value: unknown): string[] | null {
  const raw = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? [value]
      : ["acme"];
  const customers = raw
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim().toLowerCase());
  if (
    customers.length === 0 ||
    customers.some((customer) => !isDemoCustomer(customer))
  ) {
    return null;
  }
  return [...new Set(customers)];
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

function readPort(raw: string | undefined): number {
  const value = raw?.trim();
  if (!value) {
    return 3847;
  }
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`PORT must be an integer from 1 to 65535, not ${value}`);
  }
  return port;
}

function listen(
  server: ReturnType<typeof createServer>,
  port: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "0.0.0.0", () => {
      server.off("error", reject);
      resolve();
    });
  });
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
