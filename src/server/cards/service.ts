import { and, desc, eq } from "drizzle-orm";
import { formatUsd, MAX_MICRO, minBig } from "@/lib/money";
import { raiseAlert } from "../alerts";
import { audit } from "../audit";
import type { Session } from "../auth/service";
import { db, schema } from "../db";
import { AppError, notFound } from "../errors";
import { beginFunding, closeFunding, confirmFunding, CONFIRMED_FUNDING_EVIDENCE, isInFlight, markFundingInFlight, strandFunding, type Funding } from "../money-trail/engine";
import { scopeOf, type Scope } from "../money-trail/ledger";
import { cardsProvider } from "../providers";
import { ProviderRejectedError } from "../trading/provider";
import { LOST_AFTER_MS } from "../trading/service";
import { reconcileWallet, tryReconcile, withReconciledWallet } from "../wallet/reconcile";

const { cardFundings, cards } = schema;
export type Card = typeof cards.$inferSelect;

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

async function feeQuote(session: Session, creditMicro: bigint) {
  if (creditMicro <= 0n || creditMicro > MAX_MICRO) throw new AppError("validation", "Enter a valid amount.", { amount: "Enter a valid amount." });
  return cardsProvider(session.environment).quoteFunding(creditMicro);
}

const notEnoughUsdc = () => new AppError("validation", "Your wallet doesn't have enough USDC for this amount and its fee.", { amount: "You don't have enough USDC." });

/** The fee, and how much of the total could be attributed to sales, from a fresh look at the wallet. */
export async function quoteFunding(session: Session, creditMicro: bigint) {
  const quote = await feeQuote(session, creditMicro);
  const basis = await reconcileWallet(scopeOf(session), "funding_review");
  const total = quote.creditMicro + quote.feeMicro;
  if (basis.balanceMicro !== null && basis.balanceMicro < total) throw notEnoughUsdc();
  return { ...quote, attributedMicro: minBig(basis.attributableMicro, total), balance: { status: basis.status, reason: basis.reason, asOf: basis.asOf } };
}

export type StartFunding = {
  amountMicro: bigint;
  expectedFeeMicro: bigint;
  /** What the person was shown when they reviewed it. Nothing starts if less than that can be attributed now. */
  expectedAttributedMicro?: bigint;
  idempotencyKey: string;
  simulate?: string;
};

export async function startFunding(session: Session, input: StartFunding) {
  const scope = scopeOf(session);
  const provider = cardsProvider(session.environment);
  const card = await requireCard(scope);
  if (card.status !== "active") throw new AppError("conflict", "Unfreeze the card before adding funds.");
  const quote = await feeQuote(session, input.amountMicro);
  if (quote.feeMicro !== input.expectedFeeMicro) throw new AppError("conflict", "The fee changed since you reviewed it. Review the new total and confirm again.");
  const total = quote.creditMicro + quote.feeMicro;

  const started = await withReconciledWallet(scope, "card_funding", async (tx, basis) => {
    const [repeat] = await tx
      .select({ id: cardFundings.id })
      .from(cardFundings)
      .where(and(eq(cardFundings.walletId, scope.walletId), eq(cardFundings.idempotencyKey, input.idempotencyKey)));
    // Reported from outside the transaction, so refusing the funding doesn't undo what the check found.
    if (!repeat && basis.balanceMicro !== null && basis.balanceMicro < total) return { refused: notEnoughUsdc() };
    const attributed = minBig(basis.attributableMicro, total);
    if (!repeat && input.expectedAttributedMicro !== undefined && attributed < input.expectedAttributedMicro) {
      return { refused: new AppError("conflict", `Only ${formatUsd(attributed)} of this can be attributed to your sales now, which is less than you reviewed. Review it again before you confirm.`) };
    }
    const result = await beginFunding(
      scope,
      {
        cardId: card.id,
        idempotencyKey: input.idempotencyKey,
        requestedMicro: quote.creditMicro,
        estimatedFeeMicro: quote.feeMicro,
        provider: provider.id,
        initiatedAt: new Date(),
        attributableMicro: basis.attributableMicro,
        balanceCheckId: basis.checkId,
      },
      tx,
    );
    if (result.created) {
      await audit(tx, {
        action: "funding.started",
        userId: session.userId,
        ...scope,
        entityType: "card_funding",
        entityId: result.funding.id,
        detail: { attributedMicro: `${result.attributedMicro}`, balanceStatus: basis.status, balanceReason: basis.reason },
      });
    }
    return result;
  });
  if ("refused" in started) throw started.refused;
  const { funding, created } = started;
  if (!created) return funding;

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

export async function syncFunding(scope: Scope, id: string): Promise<Funding> {
  const [funding] = await db()
    .select()
    .from(cardFundings)
    .where(and(eq(cardFundings.id, id), eq(cardFundings.walletId, scope.walletId), eq(cardFundings.environment, scope.environment)));
  if (!funding) throw notFound("card funding");
  if (!isInFlight(funding) && funding.status !== "unresolved") return funding;

  const status = await cardsProvider(scope.environment).getFundingStatus({ fundingId: id, ref: funding.providerRef });
  // The provider already said that it has this money. Only crediting the card changes that.
  if (funding.status === "unresolved" && status.state !== "confirmed") return funding;
  let result = funding;
  if (status.state !== "not_found") {
    // Also picks up a reference that a lost response never delivered.
    const inFlight = status.state === "processing" || status.state === "unknown" ? status.state : null;
    if ((status.ref && status.ref !== funding.providerRef) || (inFlight && inFlight !== funding.status)) {
      result = await markFundingInFlight(scope, id, { status: inFlight ?? "processing", providerRef: status.ref });
    }
  }
  if (status.state === "confirmed") {
    result = await confirmFunding(scope, id, {
      creditedMicro: status.creditedMicro,
      feeMicro: status.feeMicro,
      confirmedAt: status.at,
      evidence: CONFIRMED_FUNDING_EVIDENCE[scope.environment],
    });
  } else if (status.state === "unresolved") {
    result = await strandFunding(scope, id, { receivedMicro: status.receivedMicro, reason: status.reason, at: new Date() });
    await raiseAlert({
      kind: "funding_unresolved",
      summary: "the card provider has the money for a card funding that didn't reach the card",
      environment: scope.environment,
      entityType: "card_funding",
      entityId: id,
    });
  } else if (status.state === "failed") {
    result = await closeFunding(scope, id, { status: "failed", reason: status.reason, at: new Date() });
  } else if (status.state === "not_found" && Date.now() - funding.initiatedAt.getTime() > LOST_AFTER_MS) {
    result = await closeFunding(scope, id, { status: "failed", reason: "The provider never received this request.", at: new Date() });
  }
  if (!isInFlight(result)) {
    await audit(db(), { action: `funding.${result.status}`, ...scope, entityType: "card_funding", entityId: id });
    // The funding is settled either way. A balance that couldn't be read keeps its old date.
    await refreshCard(scope).catch((error: unknown) => console.error(`Card refresh failed: ${(error as Error).name}`));
    await tryReconcile(scope, "funding_settled");
  }
  return result;
}
