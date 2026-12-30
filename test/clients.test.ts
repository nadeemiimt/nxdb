import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const root = new URL("..", import.meta.url).pathname;

describe("language HTTP clients", () => {
  let child: ChildProcess | undefined;

  afterEach(async () => {
    if (child && !child.killed) {
      child.kill("SIGTERM");
    }
    child = undefined;
  });

  it("lets the Python client run the agent operations", async () => {
    const server = await startServer();
    const result = await run("python3", ["test_client.py"], {
      cwd: join(root, "clients/python"),
      env: clientEnv(server),
    });
    expect(result.code, result.output).toBe(0);
  });

  it("lets the Go client run the agent operations", async () => {
    const server = await startServer();
    const result = await run("go", ["test", "./..."], {
      cwd: join(root, "clients/go"),
      env: clientEnv(server),
    });
    expect(result.code, result.output).toBe(0);
  });

  it("lets the Java client run the agent operations", async () => {
    const server = await startServer();
    const outDir = await mkdtemp(join(tmpdir(), "rowtruth-java-"));
    const compile = await run(
      "javac",
      ["-d", outDir, "RowtruthClient.java", "RowtruthClientTest.java"],
      { cwd: join(root, "clients/java") },
    );
    expect(compile.code, compile.output).toBe(0);
    const result = await run("java", ["-cp", outDir, "RowtruthClientTest"], {
      env: clientEnv(server),
    });
    expect(result.code, result.output).toBe(0);
  });

  it("rejects client calls without database credentials when auth is on", async () => {
    const server = await startServer({ auth: true });
    const python = await run("python3", ["test_client.py"], {
      cwd: join(root, "clients/python"),
      env: { ...clientEnv(server), ROWTRUTH_AUTH: "1" },
    });
    expect(python.code, python.output).toBe(0);

    const go = await run("go", ["test", "./..."], {
      cwd: join(root, "clients/go"),
      env: { ...clientEnv(server), ROWTRUTH_AUTH: "1" },
    });
    expect(go.code, go.output).toBe(0);
  });

  async function startServer(options: { auth?: boolean } = {}) {
    child = spawn(
      join(root, "node_modules/.bin/tsx"),
      ["test/client-server.ts"],
      {
        cwd: root,
        env: {
          ...process.env,
          PORT: "0",
          ROWTRUTH_AUTH: options.auth ? "1" : "0",
          ROWTRUTH_USER: "ubuntu",
          ROWTRUTH_PASSWORD: "ubuntu",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const line = await readLine(child);
    const info = JSON.parse(line) as { port: number; rowId: string };
    return { ...info, auth: options.auth === true };
  }
});

function clientEnv(server: { port: number; rowId: string; auth: boolean }) {
  return {
    ...process.env,
    ROWTRUTH_URL: `http://127.0.0.1:${server.port}`,
    ROWTRUTH_ROW_ID: server.rowId,
    ROWTRUTH_USER: server.auth ? "ubuntu" : "",
    ROWTRUTH_PASSWORD: server.auth ? "ubuntu" : "",
  };
}

function readLine(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline >= 0) {
        child.stdout?.off("data", onData);
        resolve(buffer.slice(0, newline));
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
    });
    child.on("exit", (code) => {
      reject(new Error(`client server exited ${code}: ${buffer}`));
    });
    setTimeout(() => reject(new Error(`client server did not start: ${buffer}`)), 10_000);
  });
}

function run(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout?.on("data", (chunk) => {
      output += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk) => {
      output += chunk.toString("utf8");
    });
    child.on("exit", (code) => resolve({ code, output }));
  });
}
