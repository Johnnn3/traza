import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { centsToMicro } from "@/lib/money";
import type { Session } from "../auth/service";
import { findCard, syncCard, syncFunding } from "../cards/service";
import { db, schema } from "../db";
import { AppError, notFound } from "../errors";
import { scopeOf } from "../money-trail/ledger";
import { forgetAnswers } from "./cards-provider";
import { toDollars, vibed } from "./client";

const { cardFundings } = schema;

/* What someone would do in the real world, played by Vibed's own sandbox. TRAZA
 * asks Vibed to pretend, and then finds out what happened the usual way. */

const PROVIDER = "vibed";
/** Vibed doesn't document these answers, and TRAZA takes nothing from them. */
const anyAnswer = z.object({});

function requireSandbox(session: Session) {
  if (session.environment !== "sandbox") throw new AppError("forbidden", "This is only for the Sandbox environment.");
}

/** Pretends that the person paid for a card or a load. No USDC moves. */
export async function simulatePayment(session: Session, fundingId: string) {
  requireSandbox(session);
  const scope = scopeOf(session);
  const [funding] = await db()
    .select()
    .from(cardFundings)
    .where(and(eq(cardFundings.id, fundingId), eq(cardFundings.walletId, scope.walletId), eq(cardFundings.environment, scope.environment), eq(cardFundings.provider, PROVIDER)));
  if (!funding?.providerRef) throw notFound("card funding");
  if (funding.status !== "awaiting_payment") throw new AppError("conflict", "This payment isn't waiting any more.");
  await vibed({ method: "POST", path: `/sandbox/payments/${encodeURIComponent(funding.providerRef)}/pay`, idempotencyKey: `pay:${funding.id}` }, anyAnswer);
  forgetAnswers();
  return syncFunding(scope, funding.id);
}

/** Pretends to pay with the card. Whether it goes through is up to Vibed's sandbox. */
export async function simulateCardPurchase(session: Session, input: { amountMinor: bigint; merchant: string; outcome: "approved" | "declined" }) {
  requireSandbox(session);
  const scope = scopeOf(session);
  const card = await findCard(scope);
  if (!card?.providerRef || card.provider !== PROVIDER) throw notFound("card");
  if (card.status !== "active") throw new AppError("conflict", "This card can't pay at the moment.");
  await vibed(
    {
      method: "POST",
      path: `/sandbox/cards/${encodeURIComponent(card.providerRef)}/transactions`,
      idempotencyKey: randomUUID(),
      body: { amount_usd: toDollars(centsToMicro(input.amountMinor)), merchant: input.merchant, outcome: input.outcome },
    },
    anyAnswer,
  );
  forgetAnswers();
  await syncCard(scope, card.id);
}
