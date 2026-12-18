import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    env: { TZ: "Pacific/Kiritimati" },
    hookTimeout: 120_000,
  },
});
