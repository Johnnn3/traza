import { and, eq, inArray } from "drizzle-orm";
import type { EvidenceStatus } from "@/lib/evidence";
import { audit } from "../audit";
import type { Session } from "../auth/service";
import { db, schema } from "../db";
import { AppError, notFound } from "../errors";
import { recordSaleProceeds, redeployProceeds } from "../money-trail/engine";
import { scopeOf, withWalletLock, type Scope } from "../money-trail/ledger";
import { tradingProvider } from "../providers";
import { verifySaleOnSolana } from "../verification/solana";
import { ProviderRejectedError, type TradeOrder } from "./provider";

const { tokens, trades, wallets } = schema;
export type Trade = typeof trades.$inferSelect;

/** How long a missing order may be unknown to the provider before we treat it as never sent. */
export const LOST_AFTER_MS = 2 * 60_000;

const owned = (scope: Scope, id: string) => and(eq(trades.id, id), eq(trades.walletId, scope.walletId), eq(trades.environment, scope.environment));

async function load(scope: Scope, id: string) {
  const [row] = await db()
    .select({ trade: trades, token: tokens, address: wallets.address })
    .from(trades)
    .innerJoin(tokens, eq(tokens.id, trades.tokenId))
    .innerJoin(wallets, eq(wallets.id, trades.walletId))
    .where(owned(scope, id));
  if (!row) throw notFound("trade");
  return row;
}

export async function quoteTrade(session: Session, input: { side: "sell" | "buy"; mint: string; tokenAmount: bigint }) {
  const provider = tradingProvider(session.environment);
  const [token] = await db().select().from(tokens).where(and(eq(tokens.environment, session.environment), eq(tokens.mint, input.mint)));
  if (!token) throw notFound("token");
  const quote = await provider.getQuote(input);
  if (quote.usdcMicro <= 0n) throw new AppError("validation", "That amount is worth less than the smallest USDC unit. Enter a larger amount.", { amount: "Enter a larger amount." });

  const holdings = await provider.getHoldings({ walletId: session.walletId, address: session.address });
  if (input.side === "sell" && (holdings.tokens[input.mint] ?? 0n) < input.tokenAmount) {
    throw new AppError("validation", `You don't have that much ${token.symbol}.`, { amount: `You don't have that much ${token.symbol}.` });
  }
  if (input.side === "buy" && holdings.usdcMicro < quote.usdcMicro) {
    throw new AppError("validation", "You don't have enough USDC for this purchase.", { amount: "You don't have enough USDC." });
  }
  const [trade] = await db()
    .insert(trades)
    .values({
      ...scopeOf(session),
      tokenId: token.id,
      side: input.side,
      provider: provider.id,
      tokenAmount: input.tokenAmount,
      quotedUsdcMicro: quote.usdcMicro,
      minUsdcMicro: quote.minUsdcMicro,
      networkFeeLamports: quote.networkFeeLamports,
      slippageBps: quote.slippageBps,
      quoteExpiresAt: quote.expiresAt,
    })
    .returning();
  return trade!;
}

export async function confirmTrade(session: Session, id: string, input: { signedTransaction?: string; simulate?: string }) {
  const scope = scopeOf(session);
  const provider = tradingProvider(session.environment);
  const { trade, token, address } = await load(scope, id);
  if (trade.status !== "quoted") return { trade };
  const order: TradeOrder = {
    tradeId: trade.id,
    walletId: scope.walletId,
    walletAddress: address,
    side: trade.side,
    mint: token.mint,
    tokenAmount: trade.tokenAmount,
    quotedUsdcMicro: trade.quotedUsdcMicro,
  };
  if (trade.quoteExpiresAt < new Date()) {
    await db().update(trades).set({ status: "expired", updatedAt: new Date() }).where(and(owned(scope, id), eq(trades.status, "quoted")));
    throw new AppError("conflict", "This quote expired. Get a new one to continue.");
  }
  const preparation = await provider.prepare(order);
  if (preparation.kind === "wallet_signature" && !input.signedTransaction) return { trade, signThis: preparation.transaction };

  // Claim the trade first. A double click finds it already claimed and submits nothing.
  const [claimed] = await db()
    .update(trades)
    .set({ status: "signed", updatedAt: new Date() })
    .where(and(owned(scope, id), eq(trades.status, "quoted")))
    .returning();
  if (!claimed) return { trade: (await load(scope, id)).trade };

  try {
    const { ref, signature } = await provider.submit(order, input);
    const [submitted] = await db()
      .update(trades)
      .set({ status: "submitted", providerRef: ref, signature, submittedAt: new Date(), updatedAt: new Date() })
      .where(and(owned(scope, id), eq(trades.status, "signed")))
      .returning();
    await audit(db(), { action: "trade.submitted", userId: session.userId, ...scope, entityType: "trade", entityId: id });
    return { trade: submitted ?? claimed };
  } catch (error) {
    if (error instanceof ProviderRejectedError) return { trade: await failTrade(scope, id, error.message) };
    // Outcome unknown: leave it as signed. Sync asks the provider what happened.
    return { trade: claimed };
  }
}

async function failTrade(scope: Scope, id: string, reason: string) {
  const [failed] = await db()
    .update(trades)
    .set({ status: "failed", failureReason: reason, evidence: "unable_to_verify", updatedAt: new Date() })
    .where(and(owned(scope, id), inArray(trades.status, ["signed", "submitted", "confirmed"])))
    .returning();
  if (failed) await audit(db(), { action: "trade.failed", ...scope, entityType: "trade", entityId: id });
  return failed ?? (await load(scope, id)).trade;
}

export async function cancelTrade(session: Session, id: string) {
  const scope = scopeOf(session);
  const [row] = await db()
    .update(trades)
    .set({ status: "cancelled", updatedAt: new Date() })
    .where(and(owned(scope, id), eq(trades.status, "quoted")))
    .returning();
  return row ?? (await load(scope, id)).trade;
}

export const isTradePending = (t: Pick<Trade, "status">) => ["signed", "submitted", "confirmed"].includes(t.status);

/** Asks the provider for the latest state and applies it. Safe to call at any time, repeatedly. */
export async function syncTrade(scope: Scope, id: string): Promise<Trade> {
  const { trade, token, address } = await load(scope, id);
  if (!isTradePending(trade)) return trade;
  const status = await tradingProvider(scope.environment).getStatus({ tradeId: id, ref: trade.providerRef });

  if (status.state === "failed") return failTrade(scope, id, status.reason);
  if (status.state === "not_found") {
    if (Date.now() - trade.updatedAt.getTime() < LOST_AFTER_MS) return trade;
    return failTrade(scope, id, "The provider never received this order.");
  }
  if (status.state === "confirmed" && trade.status !== "confirmed") {
    const [row] = await db()
      .update(trades)
      .set({ status: "confirmed", confirmedAt: status.at, updatedAt: new Date() })
      .where(and(owned(scope, id), inArray(trades.status, ["signed", "submitted"])))
      .returning();
    return row ?? (await load(scope, id)).trade;
  }
  if (status.state !== "finalized") return trade;

  let result = { netUsdcMicro: status.netUsdcMicro, tokenAmount: status.tokenAmount, at: status.at };
  let evidence: EvidenceStatus = scope.environment === "demo" ? "sample" : "sandbox_test";
  if (scope.environment === "live") {
    // The provider's word isn't enough for a live sale: use what Solana shows.
    const check = trade.side === "sell" && trade.signature ? await verifySaleOnSolana({ signature: trade.signature, wallet: address, mint: token.mint }) : null;
    if (trade.side === "sell" && !check) return trade; // Couldn't check yet. Try again on the next sync.
    evidence = check?.ok ? "verified_solana" : "unable_to_verify";
    if (check?.ok) result = check;
  }

  return withWalletLock(scope, async (tx) => {
    const [row] = await tx
      .update(trades)
      .set({
        status: "finalized",
        actualUsdcMicro: result.netUsdcMicro,
        actualTokenAmount: result.tokenAmount,
        confirmedAt: trade.confirmedAt ?? result.at,
        finalizedAt: result.at,
        evidence,
        updatedAt: new Date(),
      })
      .where(and(owned(scope, id), inArray(trades.status, ["signed", "submitted", "confirmed"])))
      .returning();
    if (!row) return (await load(scope, id)).trade;
    if (row.side === "sell") await recordSaleProceeds(scope, id, tx);
    else await redeployProceeds(scope, { tradeId: id, usdcMicro: result.netUsdcMicro, at: result.at }, tx);
    await audit(tx, { action: "trade.finalized", ...scope, entityType: "trade", entityId: id });
    return row;
  });
}
