import { and, desc, eq } from "drizzle-orm";
import type { Environment, EvidenceStatus } from "@/lib/evidence";
import { MAX_MICRO } from "@/lib/money";
import { audit } from "../audit";
import type { Session } from "../auth/service";
import { db, schema } from "../db";
import { AppError, notFound } from "../errors";
import { beginFunding, closeFunding, confirmFunding, markFundingInFlight, type Funding } from "../money-trail/engine";
import { scopeOf, type Scope } from "../money-trail/ledger";
import { cardsProvider, tradingProvider } from "../providers";
import { ProviderRejectedError } from "../trading/provider";
import { LOST_AFTER_MS } from "../trading/service";

const { cardFundings, cards } = schema;
export type Card = typeof cards.$inferSelect;

const CONFIRMED_EVIDENCE: Record<Environment, EvidenceStatus> = { demo: "sample", sandbox: "sandbox_test", live: "confirmed_vibed" };

export async function findCard(scope: Scope): Promise<Card | undefined> {
  const [card] = await db()
    .select()
    .from(cards)
    .where(and(eq(cards.walletId, scope.walletId), eq(cards.environment, scope.environment)))
    .orderBy(desc(cards.createdAt))
    .limit(1);
  return card;
}

async function requireCard(scope: Scope) {
  const card = await findCard(scope);
  if (!card) throw notFound("card");
  return card;
}

/** Copies the balance and status the provider reports onto our record. */
export async function refreshCard(scope: Scope) {
  const card = await requireCard(scope);
  const snapshot = await cardsProvider(scope.environment).getCard({ walletId: scope.walletId, ref: card.providerRef });
  await db()
    .update(cards)
    .set({ balanceMicro: snapshot.balanceMicro, status: snapshot.status, balanceAsOf: new Date() })
    .where(eq(cards.id, card.id));
}

export async function setCardFrozen(session: Session, frozen: boolean) {
  const provider = cardsProvider(session.environment);
  const card = await requireCard(scopeOf(session));
  if (!provider.canFreeze || card.status === "closed") throw new AppError("conflict", "This card can't be frozen or unfrozen.");
  await provider.setFrozen({ walletId: session.walletId, ref: card.providerRef, frozen });
  await db().update(cards).set({ status: frozen ? "frozen" : "active" }).where(eq(cards.id, card.id));
  await audit(db(), {
    action: frozen ? "card.frozen" : "card.unfrozen",
    userId: session.userId,
    walletId: session.walletId,
    environment: session.environment,
    entityType: "card",
    entityId: card.id,
  });
}

export async function quoteFunding(session: Session, creditMicro: bigint) {
  if (creditMicro <= 0n || creditMicro > MAX_MICRO) throw new AppError("validation", "Enter a valid amount.", { amount: "Enter a valid amount." });
  return cardsProvider(session.environment).quoteFunding(creditMicro);
}

export async function startFunding(session: Session, input: { amountMicro: bigint; expectedFeeMicro: bigint; idempotencyKey: string; simulate?: string }) {
  const scope = scopeOf(session);
  const provider = cardsProvider(session.environment);
  const card = await requireCard(scope);
  if (card.status !== "active") throw new AppError("conflict", "Unfreeze the card before adding funds.");
  const quote = await quoteFunding(session, input.amountMicro);
  if (quote.feeMicro !== input.expectedFeeMicro) throw new AppError("conflict", "The fee changed since you reviewed it. Review the new total and confirm again.");

  const wallet = await tradingProvider(session.environment).getHoldings({ walletId: session.walletId, address: session.address });
  const [repeat] = await db()
    .select()
    .from(cardFundings)
    .where(and(eq(cardFundings.walletId, scope.walletId), eq(cardFundings.idempotencyKey, input.idempotencyKey)));
  if (!repeat && wallet.usdcMicro < quote.creditMicro + quote.feeMicro) {
    throw new AppError("validation", "Your wallet doesn't have enough USDC for this amount and its fee.", { amount: "You don't have enough USDC." });
  }

  const { funding, created } = await beginFunding(scope, {
    cardId: card.id,
    idempotencyKey: input.idempotencyKey,
    requestedMicro: quote.creditMicro,
    estimatedFeeMicro: quote.feeMicro,
    provider: provider.id,
    initiatedAt: new Date(),
  });
  if (!created) return funding;
  await audit(db(), { action: "funding.started", userId: session.userId, ...scope, entityType: "card_funding", entityId: funding.id });

  try {
    const { ref } = await provider.fund({
      fundingId: funding.id,
      walletId: scope.walletId,
      cardRef: card.providerRef,
      creditMicro: quote.creditMicro,
      feeMicro: quote.feeMicro,
      simulate: input.simulate,
    });
    return await markFundingInFlight(scope, funding.id, { status: "processing", providerRef: ref });
  } catch (error) {
    if (error instanceof ProviderRejectedError) return closeFunding(scope, funding.id, { status: "failed", reason: error.message, at: new Date() });
    // We don't know whether the money moved, so the reservation stays.
    return markFundingInFlight(scope, funding.id, { status: "unknown" });
  }
}

export const isFundingPending = (f: Pick<Funding, "status">) => ["reserved", "processing", "unknown"].includes(f.status);

export async function syncFunding(scope: Scope, id: string): Promise<Funding> {
  const [funding] = await db()
    .select()
    .from(cardFundings)
    .where(and(eq(cardFundings.id, id), eq(cardFundings.walletId, scope.walletId), eq(cardFundings.environment, scope.environment)));
  if (!funding) throw notFound("card funding");
  if (!isFundingPending(funding)) return funding;

  const status = await cardsProvider(scope.environment).getFundingStatus({ fundingId: id, ref: funding.providerRef });
  let result = funding;
  if (status.state === "confirmed") {
    result = await confirmFunding(scope, id, {
      creditedMicro: status.creditedMicro,
      feeMicro: status.feeMicro,
      confirmedAt: status.at,
      evidence: CONFIRMED_EVIDENCE[scope.environment],
    });
  } else if (status.state === "failed") {
    result = await closeFunding(scope, id, { status: "failed", reason: status.reason, at: new Date() });
  } else if (status.state === "not_found" && Date.now() - funding.initiatedAt.getTime() > LOST_AFTER_MS) {
    result = await closeFunding(scope, id, { status: "failed", reason: "The provider never received this request.", at: new Date() });
  }
  if (!isFundingPending(result)) {
    await refreshCard(scope);
    await audit(db(), { action: `funding.${result.status}`, ...scope, entityType: "card_funding", entityId: id });
  }
  return result;
}
