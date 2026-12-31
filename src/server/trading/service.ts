import { and, desc, eq, inArray } from "drizzle-orm";
import type { EvidenceStatus } from "@/lib/evidence";
import { raiseAlert } from "../alerts";
import { audit } from "../audit";
import type { Session } from "../auth/service";
import { db, schema, type Executor } from "../db";
import { AppError, notFound } from "../errors";
import { recordSaleProceeds, redeployProceeds } from "../money-trail/engine";
import { scopeOf, withWalletLock, type Scope } from "../money-trail/ledger";
import { tradingProvider } from "../providers";
import { RpcError } from "../solana/rpc";
import { isInconclusive, recordVerification, verifySaleOnSolana } from "../verification/solana";
import { tryReconcile } from "../wallet/reconcile";
import { ProviderRejectedError, TRADE_IN_FLIGHT, type OrderReferences, type TradeOrder } from "./provider";
import { acceptSigned, checkPrepared, RefusedTransaction } from "./signing";

const { tokens, tradePreparations, trades, wallets } = schema;
export type Trade = typeof trades.$inferSelect;

/** How long a missing order may be unknown to the provider before we treat it as never sent. */
export const LOST_AFTER_MS = 2 * 60_000;
/** Allowance for Solana's clock and ours disagreeing about which came first. */
const CLOCK_SKEW_MS = 5 * 60_000;

const owned = (scope: Scope, id: string) => and(eq(trades.id, id), eq(trades.walletId, scope.walletId), eq(trades.environment, scope.environment));

async function load(scope: Scope, id: string, executor: Executor = db()) {
  const [row] = await executor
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

/** Checks a provider's transaction and keeps it, so that what comes back signed can be compared with it. */
async function offerToWallet(session: Session, trade: Trade, order: TradeOrder, transaction: string) {
  const record = { userId: session.userId, ...scopeOf(session), entityType: "trade", entityId: trade.id };
  try {
    await checkPrepared(transaction, order, trade.minUsdcMicro);
  } catch (error) {
    if (error instanceof RpcError) {
      console.error(`Transaction not checked: ${error.reason}`);
      throw new AppError("provider_unavailable", "TRAZA couldn't check this sale on Solana, so your wallet wasn't asked to sign it. Nothing was sent. Try again in a moment.");
    }
    if (!(error instanceof RefusedTransaction)) throw error;
    const detail = { reason: error.reason, program: error.program };
    await audit(db(), { action: "trade.preparation_refused", ...record, detail });
    // Prices move between a quote and a signature. Every other reason means the provider built the wrong thing.
    if (error.reason === "would_fail") throw new AppError("conflict", "This sale wouldn't go through on Solana right now. Nothing was sent. Get a new quote and try again.");
    await raiseAlert({ kind: "transaction_mismatch", summary: "a provider's transaction was refused before signing", environment: session.environment, entityType: "trade", entityId: trade.id, detail });
    throw new AppError("provider_rejected", "This transaction doesn't match the sale you asked for, so your wallet wasn't asked to sign it. Nothing was sent.");
  }
  await db().insert(tradePreparations).values({ ...scopeOf(session), tradeId: trade.id, transaction });
  return transaction;
}

const REFUSED_SIGNATURE: Record<string, string> = {
  wallet_added_checks: "Your wallet added its own safety checks, so this is no longer the transaction TRAZA prepared.",
  bad_signature: "This transaction doesn't carry a valid signature from your wallet.",
};

/** Accepts a signature only over the newest transaction TRAZA prepared for this trade. */
async function takeFromWallet(session: Session, trade: Trade, address: string, returned: string) {
  const scope = scopeOf(session);
  const [prepared] = await db()
    .select({ transaction: tradePreparations.transaction })
    .from(tradePreparations)
    .where(and(eq(tradePreparations.tradeId, trade.id), eq(tradePreparations.walletId, scope.walletId), eq(tradePreparations.environment, scope.environment)))
    .orderBy(desc(tradePreparations.seq))
    .limit(1);
  try {
    if (!prepared) throw new RefusedTransaction("nothing_prepared");
    return acceptSigned(prepared.transaction, returned, address);
  } catch (error) {
    if (!(error instanceof RefusedTransaction)) throw error;
    await audit(db(), { action: "trade.signature_refused", userId: session.userId, ...scope, entityType: "trade", entityId: trade.id, detail: { reason: error.reason } });
    throw new AppError("validation", `${REFUSED_SIGNATURE[error.reason] ?? "This isn't the transaction TRAZA prepared for this trade."} It wasn't sent, and nothing was sold.`);
  }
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
  // A signed transaction is compared with the one already prepared. Preparing again would give a different one.
  const signed = input.signedTransaction === undefined ? null : await takeFromWallet(session, trade, address, input.signedTransaction);
  if (!signed) {
    const preparation = await provider.prepare(order);
    if (preparation.kind === "wallet_signature") return { trade, signThis: await offerToWallet(session, trade, order, preparation.transaction) };
  }

  // Claim the trade first. A double click finds it already claimed and submits nothing.
  const [claimed] = await db()
    .update(trades)
    // The wallet's signature identifies the transaction, so it's known before anyone sends it.
    .set({ status: "signed", signature: signed?.signature, updatedAt: new Date() })
    .where(and(owned(scope, id), eq(trades.status, "quoted")))
    .returning()
    .catch((error: { cause?: { constraint?: string } }) => {
      if (error.cause?.constraint !== "trades_signature") throw error;
      throw new AppError("conflict", "This transaction already belongs to another trade. Get a new quote to continue.");
    });
  if (!claimed) return { trade: (await load(scope, id)).trade };

  try {
    const { ref, signature } = await provider.submit(order, { simulate: input.simulate, signedTransaction: signed?.transaction });
    if (signed && signature && signature !== signed.signature) {
      await audit(db(), { action: "trade.signature_mismatch", ...scope, entityType: "trade", entityId: id });
      await raiseAlert({ kind: "transaction_mismatch", summary: "a provider reported a different transaction from the one that was signed", environment: scope.environment, entityType: "trade", entityId: id });
    }
    const [submitted] = await db()
      .update(trades)
      .set({ status: "submitted", providerRef: ref, signature: signed?.signature ?? signature, submittedAt: new Date(), updatedAt: new Date() })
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
    .where(and(owned(scope, id), inArray(trades.status, [...TRADE_IN_FLIGHT])))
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

export const isTradePending = (t: Pick<Trade, "status">) => (TRADE_IN_FLIGHT as readonly string[]).includes(t.status);

/** Fills in references a lost submit response never delivered. One that's already known is never replaced. */
async function learnReferences(scope: Scope, trade: Trade, { ref, signature }: OrderReferences): Promise<Trade> {
  if ((ref && trade.providerRef && ref !== trade.providerRef) || (signature && trade.signature && signature !== trade.signature)) {
    throw new AppError("conflict", "The provider gave a second reference for the same trade.");
  }
  if ((!ref || trade.providerRef) && (!signature || trade.signature)) return trade;
  const [row] = await db()
    .update(trades)
    .set({ providerRef: trade.providerRef ?? ref, signature: trade.signature ?? signature, updatedAt: new Date() })
    .where(owned(scope, trade.id))
    .returning();
  return row!;
}

/** Asks the provider for the latest state and applies it. Safe to call at any time, repeatedly. */
export async function syncTrade(scope: Scope, id: string): Promise<Trade> {
  const { trade: stored, token, address } = await load(scope, id);
  if (!isTradePending(stored)) return stored;
  const status = await tradingProvider(scope.environment).getStatus({ tradeId: id, ref: stored.providerRef });

  if (status.state === "not_found") {
    if (Date.now() - stored.updatedAt.getTime() < LOST_AFTER_MS) return stored;
    return failTrade(scope, id, "The provider never received this order.");
  }
  const trade = await learnReferences(scope, stored, status);
  if (status.state === "failed") return failTrade(scope, id, status.reason);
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
    evidence = "unable_to_verify";
    if (trade.side === "sell") {
      // The provider's word isn't enough for a live sale: use what Solana shows.
      const check = await verifySaleOnSolana({
        signature: trade.signature,
        wallet: address,
        mint: token.mint,
        orderedAmount: trade.tokenAmount,
        notBefore: new Date(trade.createdAt.getTime() - CLOCK_SKEW_MS),
      });
      await withWalletLock(scope, (tx) => recordVerification(tx, scope, id, trade.signature, check));
      if (isInconclusive(check)) return trade; // Neither proven nor disproven. The next sync asks again.
      if (check.reason === "failed_on_chain") return failTrade(scope, id, "This transaction failed on Solana, so nothing was sold.");
      if (check.outcome === "verified") {
        evidence = "verified_solana";
        result = { netUsdcMicro: check.netUsdcMicro, tokenAmount: check.tokenAmount, at: check.at };
      }
    }
  }

  const finalized = await withWalletLock(scope, async (tx) => {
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
      .where(and(owned(scope, id), inArray(trades.status, [...TRADE_IN_FLIGHT])))
      .returning();
    if (!row) return null;
    if (row.side === "sell") await recordSaleProceeds(scope, id, tx);
    else await redeployProceeds(scope, { tradeId: id, usdcMicro: result.netUsdcMicro, at: result.at }, tx);
    await audit(tx, { action: "trade.finalized", ...scope, entityType: "trade", entityId: id });
    return row;
  });
  if (!finalized) return (await load(scope, id)).trade; // Another check got there first.
  await tryReconcile(scope, "trade_settled");
  return finalized;
}
