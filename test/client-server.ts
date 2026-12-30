import { createServer } from "node:http";
import { handleMemoryApi } from "../src/http-api.js";
import { Rowtruth } from "../src/rowtruth.js";
import { FakeAdapter } from "./fake-adapter.js";

const port = Number(process.env.PORT ?? "8787");
const requireAuth = process.env.ROWTRUTH_AUTH === "1";
const user = process.env.ROWTRUTH_USER ?? "ubuntu";
const password = process.env.ROWTRUTH_PASSWORD ?? "ubuntu";

const adapter = new FakeAdapter();
const rowtruth = new Rowtruth({
  adapter,
  requireDatabaseCredentials: requireAuth,
  databaseCredentials: requireAuth ? { user, password } : undefined,
});

const acme = await adapter.insert("acme", "monthly");
await rowtruth.catchUp();

const server = createServer((req, res) => {
  void handleMemoryApi(req, res, rowtruth, {
    requireDatabaseCredentials: requireAuth,
    databaseCredentials: requireAuth ? { user, password } : undefined,
  }).then((handled) => {
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });
});

server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  const bound = address && typeof address !== "string" ? address.port : port;
  process.stdout.write(
    JSON.stringify({ port: bound, rowId: String(acme.id) }) + "\n",
  );
});

function shutdown() {
  server.close(() => process.exit(0));
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
