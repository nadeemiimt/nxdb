import { runMcpStdio } from "../src/mcp-stdio.js";
import { Rowtruth } from "../src/rowtruth.js";
import { FakeAdapter } from "./fake-adapter.js";

const adapter = new FakeAdapter();
const rowtruth = new Rowtruth({ adapter });
await adapter.insert("acme", "monthly");
await rowtruth.catchUp();
process.stderr.write("Rowtruth MCP stdio test server ready\n");
await runMcpStdio(rowtruth);
