import { createServer } from "node:http";
import { PostgresAdapter } from "./adapters/postgres.js";
import {
  credentialsFromUrl,
  type DatabaseCredentials,
} from "./credentials.js";
import { createPool, databaseUrl } from "./db.js";
import { createMcpSession } from "./mcp.js";
import { handleMcpHttp } from "./mcp-http.js";
import { runMcpStdio } from "./mcp-stdio.js";
import { Rowtruth } from "./rowtruth.js";

/**
 * MCP server an agent host can launch.
 * Default transport is stdio. Pass --http to bind Streamable HTTP on localhost.
 *
 * Environment:
 * - DATABASE_URL
 * - ROWTRUTH_REQUIRE_CREDENTIALS=1 with ROWTRUTH_USER and ROWTRUTH_PASSWORD
 *   (stdio reads credentials from the environment, per the MCP spec)
 * - PORT for --http (default 8788)
 */
async function main(): Promise<void> {
  const httpMode = process.argv.includes("--http");
  const { rowtruth, credentials, close } = await startRowtruth();

  const shutdown = async () => {
    await rowtruth.stopWatching();
    await close();
    process.exit(0);
  };
  process.on("SIGINT", () => {
    void shutdown();
  });
  process.on("SIGTERM", () => {
    void shutdown();
  });

  const run = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (!credentials) {
      return fn();
    }
    return rowtruth.withCredentials(credentials, fn);
  };

  if (httpMode) {
    const port = Number(process.env.PORT ?? "8788");
    const session = createMcpSession();
    const server = createServer((req, res) => {
      void run(() => handleMcpHttp(req, res, rowtruth, session)).then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(port, "127.0.0.1", () => resolve());
    });
    process.stderr.write(`Rowtruth MCP HTTP: http://127.0.0.1:${port}/mcp\n`);
    return;
  }

  process.stderr.write("Rowtruth MCP stdio ready\n");
  await run(() => runMcpStdio(rowtruth));
  await shutdown();
}

async function startRowtruth(): Promise<{
  rowtruth: Rowtruth;
  credentials?: DatabaseCredentials;
  close: () => Promise<void>;
}> {
  const connectionString = databaseUrl();
  const requireAuth = process.env.ROWTRUTH_REQUIRE_CREDENTIALS === "1";
  const fromEnv =
    process.env.ROWTRUTH_USER && process.env.ROWTRUTH_PASSWORD
      ? {
          user: process.env.ROWTRUTH_USER,
          password: process.env.ROWTRUTH_PASSWORD,
        }
      : credentialsFromUrl(connectionString);
  const credentials = requireAuth ? fromEnv : undefined;
  if (requireAuth && !credentials?.user) {
    throw new Error(
      "ROWTRUTH_REQUIRE_CREDENTIALS needs ROWTRUTH_USER and ROWTRUTH_PASSWORD, or a DATABASE_URL with a user",
    );
  }

  const pool = createPool(connectionString);
  const adapter = new PostgresAdapter({ pool, connectionString });
  const rowtruth = new Rowtruth({
    adapter,
    pool,
    connectionString,
    memoryPool: pool,
    requireDatabaseCredentials: requireAuth,
    databaseCredentials: credentials,
  });
  await rowtruth.migrate();
  await rowtruth.startWatching();
  return {
    rowtruth,
    credentials,
    close: async () => {
      await pool.end();
    },
  };
}

main().catch((error) => {
  const text = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${text}\n`);
  process.exit(1);
});
