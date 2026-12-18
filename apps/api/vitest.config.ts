import { defineConfig } from "vitest/config";

const DEFAULT_MAX_WORKERS = 4;

function maxWorkers(): number {
  const raw = process.env.API_TEST_MAX_WORKERS;
  if (raw === undefined || raw === "") return DEFAULT_MAX_WORKERS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`API_TEST_MAX_WORKERS must be a positive integer, got "${raw}"`);
  }
  return value;
}

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    env: { TZ: "Pacific/Kiritimati" },
    hookTimeout: 120_000,
    maxWorkers: maxWorkers(),
  },
});
