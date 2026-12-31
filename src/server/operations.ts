import { and, eq, inArray } from "drizzle-orm";
import { syncFunding } from "./cards/service";
import { db, schema } from "./db";
import type { Scope } from "./money-trail/ledger";
import { FUNDING_OPEN } from "./money-trail/settle";
import { TRADE_IN_FLIGHT } from "./trading/provider";
import { syncTrade } from "./trading/service";

const { cardFundings, trades } = schema;

/** A short code for logs and records. Messages are left out because they can hold details that don't belong there. */
export const errorCode = (error: unknown): string => {
  const e = error as { code?: unknown; reason?: unknown; name?: unknown } | null;
  return String(e?.reason ?? e?.code ?? e?.name ?? "unknown").slice(0, 80);
};

export async function pendingOperations(scope: Scope) {
  const [t, f] = await Promise.all([
    db()
      .select({ id: trades.id })
      .from(trades)
      .where(and(eq(trades.walletId, scope.walletId), eq(trades.environment, scope.environment), inArray(trades.status, [...TRADE_IN_FLIGHT]))),
    db()
      .select({ id: cardFundings.id, status: cardFundings.status })
      .from(cardFundings)
      .where(and(eq(cardFundings.walletId, scope.walletId), eq(cardFundings.environment, scope.environment), inArray(cardFundings.status, [...FUNDING_OPEN]))),
  ]);
  return { trades: t.map((r) => r.id), fundings: f.map((r) => r.id), count: t.length + f.length, unpaid: f.filter((r) => r.status === "awaiting_payment").length };
}

/**
 * Finishes anything a closed tab or a crash left in progress, for someone who
 * is looking at the app. The background worker does the same without a browser.
 * Returns how many are still pending.
 */
export async function syncOperations(scope: Scope) {
  const pending = await pendingOperations(scope);
  const results = await Promise.allSettled([...pending.trades.map((id) => syncTrade(scope, id)), ...pending.fundings.map((id) => syncFunding(scope, id))]);
  for (const r of results) if (r.status === "rejected") console.error(`Operation check failed: ${errorCode(r.reason)}`);
  return (await pendingOperations(scope)).count;
}
