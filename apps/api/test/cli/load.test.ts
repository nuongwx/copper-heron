import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readLoadOptions, UsageError } from "../../scripts/load-options.js";
import { percentile, summarise, type Sample } from "../../scripts/load-summary.js";

const apiFolder = fileURLToPath(new URL("../../", import.meta.url));

describe("readLoadOptions", () => {
  it("keeps the defaults the published numbers came from", () => {
    expect(readLoadOptions(["--bases", "http://127.0.0.1:3101"])).toEqual({
      bases: ["http://127.0.0.1:3101"],
      clients: 10,
      seconds: 120,
      thinkMin: 0,
      thinkMax: 0,
      out: "",
      label: "run",
    });
  });

  it("reads every option after a leading --", () => {
    const args =
      "-- --bases http://a.test:1,http://b.test:2 --clients 3 --seconds 1.5 --thinkMin 10 --thinkMax 20 --out f.json --label x";
    expect(readLoadOptions(args.split(" "))).toEqual({
      bases: ["http://a.test:1", "http://b.test:2"],
      clients: 3,
      seconds: 1.5,
      thinkMin: 10,
      thinkMax: 20,
      out: "f.json",
      label: "x",
    });
  });

  it.each([
    [[], "--bases is required"],
    [["--bases", ""], "--bases is required"],
    [["--bases", "localhost"], "--bases must list http addresses"],
    [["--bases", "http://a.test,"], "--bases must list http addresses"],
    [["--bases", "http://a.test", "--clients", "0"], "--clients must be a positive integer"],
    [["--bases", "http://a.test", "--seconds", "soon"], "--seconds must be a positive number"],
    [["--bases", "http://a.test", "--thinkMin", "-1"], "--thinkMin"],
    [["--bases", "http://a.test", "--thinkMin=-1"], "--thinkMin must be zero or more"],
  ])("refuses %j", (args, message) => {
    expect(() => readLoadOptions(args)).toThrow(message);
  });

  it("raises a usage error when no address is given", () => {
    expect(() => readLoadOptions([])).toThrow(UsageError);
  });
});

describe("load summary", () => {
  it.each([
    [[10], 50, 10],
    [[1, 2, 3, 4], 50, 2],
    [[1, 2, 3, 4], 95, 4],
    [Array.from({ length: 100 }, (_, i) => i + 1), 99, 99],
    [Array.from({ length: 101 }, (_, i) => i + 1), 50, 51],
  ])("takes the nearest-rank percentile of %j at %i", (sorted, p, expected) => {
    expect(percentile(sorted, p)).toBe(expected);
  });

  it("counts slow, busy, failed and unreachable calls per endpoint and in total", () => {
    const sample = (endpoint: string, status: number, ms: number, err: string | null = null) =>
      ({ endpoint, status, ms, err }) satisfies Sample;
    const rows = summarise([
      sample("book", 201, 500),
      sample("book", 503, 501.26),
      sample("cancel", 500, 5001),
      sample("cancel", 0, 3, "ECONNREFUSED"),
    ]);
    expect(rows.map((row) => row.endpoint)).toEqual(["book", "cancel", "ALL"]);
    expect(rows[0]).toMatchObject({ n: 2, p50: 500, p95: 501.3, over500: 1, s5xx: 1, s503: 1 });
    expect(rows[2]).toEqual({
      endpoint: "ALL",
      n: 4,
      p50: 500,
      p95: 5001,
      p99: 5001,
      max: 5001,
      over500: 2,
      over5000: 1,
      s5xx: 2,
      s503: 1,
      netErr: 1,
    });
  });
});

const SPAWN_LIMIT_MS = 20_000;

const withoutNetwork = [
  "--permission",
  "--allow-fs-read=*",
  "--allow-fs-write=*",
  "--allow-child-process",
  "--allow-worker",
  "--disable-warning=SecurityWarning",
];

function runWithoutNetwork(...args: string[]) {
  return spawnSync(process.execPath, [...withoutNetwork, ...args], {
    cwd: apiFolder,
    encoding: "utf8",
    timeout: SPAWN_LIMIT_MS,
  });
}

describe("load command", { timeout: 2 * SPAWN_LIMIT_MS }, () => {
  it("runs here in a process that may not open a connection", () => {
    const run = runWithoutNetwork("--print", 'process.permission.has("net")');
    expect(run.stdout).toBe("false\n");
  });

  it("stops with one plain line when the address cannot be requested", () => {
    const run = runWithoutNetwork(
      ...["--import", "tsx", "scripts/load.ts"],
      ...["--bases", "nowhere", "--clients", "1", "--seconds", "0.1"],
    );
    expect(run.stderr).toBe("--bases must list http addresses separated by commas, got nowhere\n");
    expect(run.stdout).toBe("");
    expect(run.status).toBe(1);
  });
});
