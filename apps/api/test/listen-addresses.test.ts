import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import { networkInterfaces } from "node:os";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const LOOPBACK = "127.0.0.1";
const EVERY_ADDRESS = "0.0.0.0";
const TEST_LIMIT_MS = 60_000;
const POLL_MS = 50;

const apiFolder = fileURLToPath(new URL("../", import.meta.url));
const nonLoopbackAddresses = Object.values(networkInterfaces())
  .flatMap((addresses) => addresses ?? [])
  .filter((address) => address.family === "IPv4" && !address.internal)
  .map((address) => address.address);

type Attempt = "accepted" | "refused";

let server: ChildProcess | undefined;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, EVERY_ADDRESS, () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close(() => {
        resolve(port);
      });
    });
  });
}

function attempt(host: string, port: number): Promise<Attempt> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port });
    socket.once("connect", () => {
      socket.destroy();
      resolve("accepted");
    });
    socket.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ECONNREFUSED") resolve("refused");
      else reject(err);
    });
  });
}

async function attemptFromOutside(port: number): Promise<Attempt[]> {
  return Promise.all(nonLoopbackAddresses.map((address) => attempt(address, port)));
}

async function startServer(
  hosts: Record<string, string>,
): Promise<{ api: number; metrics: number }> {
  const api = await freePort();
  const metrics = await freePort();
  let output = "";
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "--import", "./src/telemetry/preload.ts", "src/main.ts"],
    {
      cwd: apiFolder,
      env: {
        PATH: process.env.PATH,
        PORT: String(api),
        METRICS_PORT: String(metrics),
        DATABASE_URL: "postgres://x",
        MIGRATION_DATABASE_URL: "postgres://x",
        REQUEST_HASH_SECRET: "test-secret",
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:1",
        ...hosts,
      },
    },
  );
  server = child;
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  for (const port of [metrics, api]) {
    while ((await attempt(LOOPBACK, port)) === "refused") {
      if (child.exitCode !== null) throw new Error(`the server exited early: ${output}`);
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  }
  return { api, metrics };
}

afterEach(async () => {
  if (server?.exitCode === null) {
    const exited = once(server, "exit");
    server.kill("SIGKILL");
    await exited;
  }
  server = undefined;
});

describe.skipIf(nonLoopbackAddresses.length === 0)(
  "listen addresses",
  { timeout: TEST_LIMIT_MS },
  () => {
    const everyAddress = (outcome: Attempt) => nonLoopbackAddresses.map(() => outcome);

    it("api and metrics refuse non-loopback connections when no host is set", async () => {
      const ports = await startServer({});
      expect(await attemptFromOutside(ports.api)).toEqual(everyAddress("refused"));
      expect(await attemptFromOutside(ports.metrics)).toEqual(everyAddress("refused"));
    });

    it("LISTEN_HOST opens only the api", async () => {
      const ports = await startServer({ LISTEN_HOST: EVERY_ADDRESS });
      expect(await attemptFromOutside(ports.api)).toEqual(everyAddress("accepted"));
      expect(await attemptFromOutside(ports.metrics)).toEqual(everyAddress("refused"));
    });

    it("METRICS_LISTEN_HOST opens only the metrics exporter", async () => {
      const ports = await startServer({ METRICS_LISTEN_HOST: EVERY_ADDRESS });
      expect(await attemptFromOutside(ports.api)).toEqual(everyAddress("refused"));
      expect(await attemptFromOutside(ports.metrics)).toEqual(everyAddress("accepted"));
    });
  },
);
