import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve("src"),
      // `server-only` throws outside a React Server Components build.
      "server-only": path.resolve("tests/helpers/empty.ts"),
    },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    globalSetup: "./tests/helpers/global-setup.ts",
    env: { APP_URL: "http://localhost:3000", ENABLED_ENVIRONMENTS: "demo,live" },
    testTimeout: 20_000,
    hookTimeout: 60_000,
  },
});
