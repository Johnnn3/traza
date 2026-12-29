import { and, eq, inArray } from "drizzle-orm";
import { syncFunding } from "./cards/service";
import { db, schema } from "./db";
import type { Scope } from "./money-trail/ledger";
import { syncTrade } from "./trading/service";

const { cardFundings, trades } = schema;

export async function pendingOperations(scope: Scope) {
  const [t, f] = await Promise.all([
    db()
      .select({ id: trades.id })
      .from(trades)
      .where(and(eq(trades.walletId, scope.walletId), eq(trades.environment, scope.environment), inArray(trades.status, ["signed", "submitted", "confirmed"]))),
    db()
      .select({ id: cardFundings.id })
      .from(cardFundings)
      .where(and(eq(cardFundings.walletId, scope.walletId), eq(cardFundings.environment, scope.environment), inArray(cardFundings.status, ["reserved", "processing", "unknown"]))),
  ]);
  return { trades: t.map((r) => r.id), fundings: f.map((r) => r.id), count: t.length + f.length };
}

/** Finishes anything a closed tab or a crash left in progress. Returns how many are still pending. */
export async function syncOperations(scope: Scope) {
  const pending = await pendingOperations(scope);
  await Promise.allSettled([...pending.trades.map((id) => syncTrade(scope, id)), ...pending.fundings.map((id) => syncFunding(scope, id))]);
  return (await pendingOperations(scope)).count;
}
