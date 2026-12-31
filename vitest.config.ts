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
    // Demo only is the product's default. Tests that need another environment switch it on themselves, as an operator would.
    // Test files run side by side on one database. Behind a proxy, visitors don't use up each other's request limits.
    env: { APP_URL: "http://localhost:3000", ENABLED_ENVIRONMENTS: "demo", TRUST_PROXY: "true" },
    testTimeout: 20_000,
    hookTimeout: 60_000,
  },
});
