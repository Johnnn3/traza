import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { formatUsd, MAX_MICRO, minBig } from "@/lib/money";
import { raiseAlert } from "../alerts";
import { audit } from "../audit";
import type { Session } from "../auth/service";
import { db, schema, type Executor, type Tx } from "../db";
import { AppError, notFound } from "../errors";
import { beginFunding, closeFunding, confirmFunding, CONFIRMED_FUNDING_EVIDENCE, isOpen, markFundingInFlight, strandFunding, type Funding } from "../money-trail/engine";
import { scopeOf, type Scope } from "../money-trail/ledger";
import { FUNDING_OPEN } from "../money-trail/settle";
import { ingestPaymentEvent, keepUnapplied, knownEvents } from "../payments/events";
import { cardsProvider } from "../providers";
import { ProviderRejectedError } from "../trading/provider";
import { LOST_AFTER_MS } from "../trading/service";
import { reconcileWallet, tryReconcile, withReconciledWallet } from "../wallet/reconcile";
import type { FundingTarget, NewCard, UnclearTransaction } from "./provider";

const { cardFundings, cards } = schema;
export type Card = typeof cards.$inferSelect;

/** The newest card of a wallet. */
export async function findCard(scope: Scope, executor: Executor = db()): Promise<Card | undefined> {
  const [card] = await executor
    .select()
    .from(cards)
    .where(and(eq(cards.walletId, scope.walletId), eq(cards.environment, scope.environment)))
    .orderBy(desc(cards.createdAt))
    .limit(1);
  return card;
}

/** A card that was never made, or that was closed, is no use any more. Its owner can get another one. */
export const needsNewCard = (card: Card | undefined) => !card || card.status === "failed" || card.status === "closed";

/** What TRAZA knows about the card is more than a minute old, so a page showing it should ask again. */
export const isOutOfDate = (card: Card) => !card.checkedAt || Date.now() - card.checkedAt.getTime() > 60_000;

async function requireCard(scope: Scope, id?: string) {
  const card = id
    ? (await db().select().from(cards).where(and(eq(cards.id, id), eq(cards.walletId, scope.walletId), eq(cards.environment, scope.environment))))[0]
    : await findCard(scope);
  if (!card) throw notFound("card");
  return card;
}

/** Copies what the provider reports about a card onto our record. Without an id, the wallet's newest card. */
export async function refreshCard(scope: Scope, id?: string) {
  const card = await requireCard(scope, id);
  if (!card.providerRef) return;
  const snapshot = await cardsProvider(scope.environment).getCard({ walletId: scope.walletId, ref: card.providerRef });
  await db()
    .update(cards)
    .set({
      status: snapshot.status,
      last4: snapshot.last4 ?? card.last4,
      // A balance the provider leaves out keeps the last one, with its own date.
      ...(snapshot.balanceMicro === null ? {} : { balanceMicro: snapshot.balanceMicro, balanceAsOf: snapshot.balanceAsOf }),
      checkedAt: new Date(),
    })
    .where(eq(cards.id, card.id));
}

/**
 * Brings a card in line with its provider, for providers that have to be asked:
 * its unfinished fundings, its status and balance, then what was bought with
 * it. A load that finished since the last look has to be on record before the
 * purchases it paid for. Without an id, the wallet's newest card.
 */
export async function syncCard(scope: Scope, id?: string) {
  const provider = cardsProvider(scope.environment);
  const open = await db()
    .select({ id: cardFundings.id })
    .from(cardFundings)
    .where(and(eq(cardFundings.walletId, scope.walletId), eq(cardFundings.environment, scope.environment), inArray(cardFundings.status, [...FUNDING_OPEN])));
  for (const { id } of open) await syncFunding(scope, id);
  const card = id ? await requireCard(scope, id) : await findCard(scope);
  if (!card?.providerRef) return;
  await refreshCard(scope, card.id);
  if (!provider.listTransactions) return;
  const { events, unclear } = await provider.listTransactions({ ref: card.providerRef });
  const noteId = (t: UnclearTransaction) => `transaction:${t.ref}:${t.status}`;
  // The list is the same as last time, apart from what is new on it.
  const known = await knownEvents(scope.environment, provider.id, [...events.map((e) => e.eventId), ...unclear.map(noteId)]);
  for (const event of events) if (!known.has(event.eventId)) await ingestPaymentEvent(event);
  for (const t of unclear) {
    if (known.has(noteId(t))) continue;
    await keepUnapplied(scope, {
      provider: provider.id,
      eventId: noteId(t),
      type: "card.transaction",
      payload: { cardRef: card.providerRef, ref: t.ref, status: t.status, amountMicro: t.amountMicro === null ? null : `${t.amountMicro}`, at: t.at?.toISOString() ?? null },
      reason: "the provider doesn't say enough about it",
    });
  }
}

export async function setCardFrozen(session: Session, frozen: boolean) {
  const provider = cardsProvider(session.environment);
  const card = await requireCard(scopeOf(session));
  if (!provider.canFreeze || !card.providerRef || !(card.status === "active" || card.status === "frozen")) throw new AppError("conflict", "This card can't be frozen or unfrozen.");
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

/* ---------- adding funds ---------- */

const alreadyHasCard = () => new AppError("conflict", "You already have a card.");

/** The card that funds are for. Someone without one gets it with their first funds, if the provider makes cards. */
async function fundingTarget(session: Session, issue: NewCard | undefined): Promise<{ card: Card | null; target: FundingTarget }> {
  const provider = cardsProvider(session.environment);
  const card = await findCard(scopeOf(session));
  if (!card || needsNewCard(card)) {
    if (!issue || !provider.issues.includes(issue.kind)) throw notFound("card");
    return { card: null, target: { issue } };
  }
  if (issue) throw alreadyHasCard();
  if (card.status !== "active") throw new AppError("conflict", card.status === "frozen" ? "Unfreeze the card before adding funds." : "Your card isn't ready yet. You can add funds once it's switched on.");
  return { card, target: { ref: card.providerRef!, kind: card.kind } };
}

function checkAmount(creditMicro: bigint) {
  if (creditMicro <= 0n || creditMicro > MAX_MICRO) throw new AppError("validation", "Enter a valid amount.", { amount: "Enter a valid amount." });
}

const notEnoughUsdc = () => new AppError("validation", "Your wallet doesn't have enough USDC for this amount and its fee.", { amount: "You don't have enough USDC." });

/** The fee, and how much of the total could be attributed to sales, from a fresh look at the wallet. */
export async function quoteFunding(session: Session, creditMicro: bigint, newCard?: NewCard) {
  checkAmount(creditMicro);
  const { target } = await fundingTarget(session, newCard);
  const quote = await cardsProvider(session.environment).quoteFunding(creditMicro, target);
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
  /** For someone who has no card yet: the first funds buy it. */
  newCard?: NewCard;
  simulate?: string;
};

/** The funding an earlier request with the same key started, if there was one. */
async function earlierFunding(executor: Executor, scope: Scope, input: StartFunding) {
  const [funding] = await executor
    .select()
    .from(cardFundings)
    .where(and(eq(cardFundings.walletId, scope.walletId), eq(cardFundings.idempotencyKey, input.idempotencyKey)));
  if (funding && funding.requestedMicro !== input.amountMicro) throw new AppError("conflict", "This request was already used for a different funding.");
  return funding;
}

/** The record of a card the provider will make once it's paid. The wallet's lock is held, so there can't be two. */
async function recordNewCard(tx: Tx, scope: Scope, provider: string, kind: NewCard["kind"]) {
  if (!needsNewCard(await findCard(scope, tx))) return null;
  // Vibed's cards hold US dollars. A provider with other currencies would have to say which.
  const [card] = await tx.insert(cards).values({ ...scope, provider, kind, currency: "USD", status: "issuing" }).returning();
  return card!;
}

export async function startFunding(session: Session, input: StartFunding) {
  const scope = scopeOf(session);
  const provider = cardsProvider(session.environment);
  // Answered from the record, so that a repeat never opens a second payment.
  const earlier = await earlierFunding(db(), scope, input);
  if (earlier) return earlier;
  checkAmount(input.amountMicro);
  const { card, target } = await fundingTarget(session, input.newCard);

  // Where the person pays the provider, only an opened payment has an exact price. Opening one moves no money.
  const opened = provider.openPayment ? await provider.openPayment({ key: `${scope.walletId}:${input.idempotencyKey}`, walletId: scope.walletId, creditMicro: input.amountMicro, target }) : null;
  const quote = opened ?? (await provider.quoteFunding(input.amountMicro, target));
  if (quote.feeMicro !== input.expectedFeeMicro) {
    throw new AppError("conflict", "The fee changed since you reviewed it. Review the new total and confirm again.", { feeMicro: `${quote.feeMicro}`, issueFeeMicro: `${quote.issueFeeMicro}` });
  }
  const total = quote.creditMicro + quote.feeMicro;

  const started = await withReconciledWallet(scope, "card_funding", async (tx, basis) => {
    const repeat = await earlierFunding(tx, scope, input);
    if (repeat) return { funding: repeat, created: false };
    // Reported from outside the transaction, so refusing the funding doesn't undo what the check found.
    if (basis.balanceMicro !== null && basis.balanceMicro < total) return { refused: notEnoughUsdc() };
    const attributed = minBig(basis.attributableMicro, total);
    if (input.expectedAttributedMicro !== undefined && attributed < input.expectedAttributedMicro) {
      return { refused: new AppError("conflict", `Only ${formatUsd(attributed)} of this can be attributed to your sales now, which is less than you reviewed. Review it again before you confirm.`) };
    }
    const cardId = (card ?? (await recordNewCard(tx, scope, provider.id, input.newCard!.kind)))?.id;
    if (!cardId) return { refused: alreadyHasCard() };
    const result = await beginFunding(
      scope,
      {
        cardId,
        idempotencyKey: input.idempotencyKey,
        requestedMicro: quote.creditMicro,
        estimatedFeeMicro: quote.feeMicro,
        issueFeeMicro: quote.issueFeeMicro || null,
        payment: opened ?? undefined,
        provider: provider.id,
        initiatedAt: new Date(),
        attributableMicro: basis.attributableMicro,
        balanceCheckId: basis.checkId,
      },
      tx,
    );
    await audit(tx, {
      action: "funding.started",
      userId: session.userId,
      ...scope,
      entityType: "card_funding",
      entityId: result.funding.id,
      detail: { attributedMicro: `${result.attributedMicro}`, balanceStatus: basis.status, balanceReason: basis.reason, newCard: !card },
    });
    return result;
  });
  if ("refused" in started) throw started.refused;
  const { funding, created } = started;
  // With an opened payment, the next step is the person's.
  if (!created || provider.openPayment) return funding;

  try {
    const { ref } = await provider.fund({
      fundingId: funding.id,
      walletId: scope.walletId,
      cardRef: card!.providerRef!,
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

/** Fills in the provider's id for a card that was paid for before it existed. */
async function learnCard(scope: Scope, id: string, ref: string) {
  const card = await requireCard(scope, id);
  if (card.providerRef === ref) return;
  if (card.providerRef) throw new AppError("conflict", "The provider gave a second card for the same payment.");
  await db()
    .update(cards)
    .set({ providerRef: ref, status: sql`case when ${cards.status} = 'issuing' then 'activating'::card_status else ${cards.status} end` })
    .where(and(eq(cards.id, id), isNull(cards.providerRef)));
}

/** The first funds are what makes a card. When they come to nothing, so does the card. */
const abandonCard = (id: string) => db().update(cards).set({ status: "failed" }).where(and(eq(cards.id, id), inArray(cards.status, ["issuing", "activating"])));

export async function syncFunding(scope: Scope, id: string): Promise<Funding> {
  const [funding] = await db()
    .select()
    .from(cardFundings)
    .where(and(eq(cardFundings.id, id), eq(cardFundings.walletId, scope.walletId), eq(cardFundings.environment, scope.environment)));
  if (!funding) throw notFound("card funding");
  if (!isOpen(funding) && funding.status !== "unresolved") return funding;

  const status = await cardsProvider(scope.environment).getFundingStatus({ fundingId: id, ref: funding.providerRef, since: funding.initiatedAt });
  if (status.state === "awaiting_payment") return funding;
  if (status.state !== "not_found" && status.cardRef) await learnCard(scope, funding.cardId, status.cardRef);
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
  if (!isOpen(result)) {
    await audit(db(), { action: `funding.${result.status}`, ...scope, entityType: "card_funding", entityId: id });
    if (result.status !== "confirmed") await abandonCard(funding.cardId);
    // The funding is settled either way. A balance that couldn't be read keeps its old date.
    await refreshCard(scope, funding.cardId).catch((error: unknown) => console.error(`Card refresh failed: ${(error as Error).name}`));
    await tryReconcile(scope, "funding_settled");
  }
  return result;
}
