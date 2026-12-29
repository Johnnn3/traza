import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

export default defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    files: ["src/server/**/*.ts", "src/lib/money.ts"],
    rules: {
      // Ledger code must never pass through floating point.
      "no-restricted-globals": ["error", { name: "parseFloat", message: "Use lib/money (bigint) for amounts." }],
    },
  },
  {
    files: ["src/components/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": ["error", { patterns: [{ group: ["@/server/*"], allowTypeImports: true, message: "Client components may only import types from the server." }] }],
    },
  },
  globalIgnores([".next/**", ".data/**", "next-env.d.ts", "drizzle/**"]),
]);
