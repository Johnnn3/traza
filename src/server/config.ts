import "server-only";
import { z } from "zod";
import { ENVIRONMENTS, type Environment } from "@/lib/evidence";

const schema = z.object({
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  APP_URL: z.url().default("http://localhost:3000"),
  ENABLED_ENVIRONMENTS: z
    .string()
    .default("demo,live")
    .transform((v) => v.split(",").map((s) => s.trim()).filter(Boolean))
    .pipe(z.array(z.enum(ENVIRONMENTS)).min(1)),
  SOLANA_RPC_URL: z.union([z.url(), z.literal("")]).optional(),
  TRUST_PROXY: z.enum(["true", "false"]).default("false"),
});

let cached: ReturnType<typeof load> | undefined;

function load() {
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    // Name the variables only. Values can contain credentials.
    throw new Error(`Invalid configuration: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  }
  const env = parsed.data;
  const url = new URL(env.APP_URL);
  const isLocal = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !isLocal) throw new Error("APP_URL must use https unless it is localhost");
  return {
    databaseUrl: env.DATABASE_URL,
    origin: url.origin,
    domain: url.host,
    secureCookies: url.protocol === "https:",
    environments: env.ENABLED_ENVIRONMENTS as Environment[],
    solanaRpcUrl: env.SOLANA_RPC_URL || null,
    trustProxy: env.TRUST_PROXY === "true",
  };
}

export const config = () => (cached ??= load());
