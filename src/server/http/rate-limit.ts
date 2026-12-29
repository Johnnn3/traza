import { lt, sql } from "drizzle-orm";
import { config } from "../config";
import { db, schema } from "../db";
import { AppError } from "../errors";
import { sha256 } from "../auth/tokens";

const { rateLimits } = schema;

export type Limit = { name: string; max: number; windowSeconds: number };

/** Behind an untrusted path every caller shares one bucket, because the header could be forged. */
export const clientKey = (req: Request) =>
  config().trustProxy ? (req.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() ?? "unknown") : "shared";

export async function enforceLimit(limit: Limit, subject: string, now = Date.now()) {
  const windowStart = new Date(Math.floor(now / (limit.windowSeconds * 1000)) * limit.windowSeconds * 1000);
  // Hash the subject so IP addresses aren't stored.
  const key = `${limit.name}:${sha256(subject).slice(0, 32)}`;
  const [row] = await db()
    .insert(rateLimits)
    .values({ key, windowStart, count: 1 })
    .onConflictDoUpdate({ target: [rateLimits.key, rateLimits.windowStart], set: { count: sql`${rateLimits.count} + 1` } })
    .returning();
  if (row!.count === 1) await db().delete(rateLimits).where(lt(rateLimits.windowStart, new Date(now - 24 * 60 * 60_000)));
  if (row!.count > limit.max) throw new AppError("rate_limited", "Too many requests. Wait a minute, then try again.");
}
