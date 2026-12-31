import "server-only";
import { z } from "zod";
import { ENVIRONMENTS, type Environment } from "@/lib/evidence";

const schema = z.object({
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  APP_URL: z.url().default("http://localhost:3000"),
  // Sandbox and live have to be switched on deliberately.
  ENABLED_ENVIRONMENTS: z
    .string()
    .default("demo")
    .transform((v) => v.split(",").map((s) => s.trim()).filter(Boolean))
    .pipe(z.array(z.enum(ENVIRONMENTS)).min(1)),
  SOLANA_RPC_URL: z.union([z.url(), z.literal("")]).optional(),
  TRUST_PROXY: z.enum(["true", "false"]).default("false"),
  JOB_SECRET: z.union([z.string().min(32, "must be at least 32 characters"), z.literal("")]).optional(),
  ALERT_WEBHOOK_URL: z.union([z.url(), z.literal("")]).optional(),
  // Vibed marks its test keys with this prefix. There is no setting for a live one, so nothing here can move real money.
  VIBED_SANDBOX_API_KEY: z.string().trim().regex(/^(vbd_test_[\x21-\x7e]+)?$/, "must be a Vibed sandbox key, which starts with vbd_test_. TRAZA doesn't accept live keys").optional(),
  VIBED_SANDBOX_WEBHOOK_SECRET: z.string().trim().optional(),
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
  if (env.VIBED_SANDBOX_WEBHOOK_SECRET && !env.VIBED_SANDBOX_API_KEY) {
    throw new Error("Invalid configuration: VIBED_SANDBOX_WEBHOOK_SECRET: needs VIBED_SANDBOX_API_KEY as well");
  }
  return {
    databaseUrl: env.DATABASE_URL,
    origin: url.origin,
    domain: url.host,
    secureCookies: url.protocol === "https:",
    environments: env.ENABLED_ENVIRONMENTS as Environment[],
    solanaRpcUrl: env.SOLANA_RPC_URL || null,
    trustProxy: env.TRUST_PROXY === "true",
    /** Null turns the scheduled-job endpoint off. */
    jobSecret: env.JOB_SECRET || null,
    alertWebhookUrl: env.ALERT_WEBHOOK_URL || null,
    /** Null means that Vibed's sandbox isn't connected. Without a secret, its webhooks are turned away. */
    vibedSandbox: env.VIBED_SANDBOX_API_KEY ? { apiKey: env.VIBED_SANDBOX_API_KEY, webhookSecret: env.VIBED_SANDBOX_WEBHOOK_SECRET || null } : null,
  };
}

export const config = () => (cached ??= load());
