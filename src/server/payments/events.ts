import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { ENVIRONMENTS, type Environment, type EvidenceStatus } from "@/lib/evidence";
import { audit } from "../audit";
import { db, schema, type Tx } from "../db";
import { notFound } from "../errors";
import { recordPurchase, recordRefund, reverseFunding, reversePurchase } from "../money-trail/engine";
import type { Scope } from "../money-trail/ledger";

const { cardFundings, cardPurchases, cards, providerEvents } = schema;

/* TRAZA's own normalised event. A provider adapter translates its webhook into
 * this shape after checking the webhook's authenticity. Objects are strict, so
 * an unexpected field (a card number, say) is rejected instead of stored. */

const digits = z.string().regex(/^\d{1,18}$/);
const ref = z.string().min(1).max(200);
const base = { eventId: ref, provider: ref, environment: z.enum(ENVIRONMENTS), cardRef: ref, occurredAt: z.iso.datetime() };
const currency = z.string().regex(/^[A-Z]{3}$/);

export const paymentEventSchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...base,
    type: z.enum(["purchase.pending", "purchase.completed", "purchase.declined"]),
    purchase: z.strictObject({
      ref,
      merchant: z.string().trim().min(1).max(120).refine((m) => !/\d[\d -]{11,}\d/.test(m), "Looks like it contains a card number"),
      amountMinor: digits,
      currency,
      usdMicro: digits.nullable(),
      exchangeRate: z.string().max(40).nullable().default(null),
      conversionFeeMicro: digits.nullable().default(null),
      conversionSource: z.string().max(80).nullable().default(null),
    }),
  }),
  z.strictObject({
    ...base,
    type: z.literal("refund.completed"),
    refund: z.strictObject({ ref, purchaseRef: ref, amountMinor: digits, currency, usdMicro: digits.nullable() }),
  }),
  z.strictObject({ ...base, type: z.literal("purchase.reversed"), reversal: z.strictObject({ ref, purchaseRef: ref, reason: z.string().max(200) }) }),
  z.strictObject({
    ...base,
    type: z.literal("funding.reversed"),
    reversal: z.strictObject({ ref, fundingRef: ref, amountMicro: digits, reason: z.string().max(200) }),
  }),
]);
export type PaymentEvent = z.input<typeof paymentEventSchema>;

const EVIDENCE: Record<Environment, EvidenceStatus> = { demo: "sample", sandbox: "sandbox_test", live: "reported_vibed" };
const optional = (v: string | null) => (v === null ? null : BigInt(v));

/**
 * Applies one provider event exactly once. The event row and its effects commit
 * together, so if processing fails nothing is kept and a redelivery can retry.
 */
export async function ingestPaymentEvent(input: PaymentEvent, outer?: Tx): Promise<{ duplicate: boolean; entityId?: string }> {
  const event = paymentEventSchema.parse(input);
  const run = async (tx: Tx) => {
    const [row] = await tx
      .insert(providerEvents)
      .values({ environment: event.environment, provider: event.provider, eventId: event.eventId, type: event.type, payload: event })
      .onConflictDoNothing()
      .returning();
    if (!row) return { duplicate: true };

    const [card] = await tx
      .select()
      .from(cards)
      .where(and(eq(cards.environment, event.environment), eq(cards.provider, event.provider), eq(cards.providerRef, event.cardRef)));
    if (!card) throw notFound("card");
    const scope: Scope = { walletId: card.walletId, environment: event.environment };
    const entityId = await apply(tx, scope, card.id, event);

    await tx.update(providerEvents).set({ status: "processed", processedAt: new Date(), walletId: scope.walletId }).where(eq(providerEvents.id, row.id));
    await audit(tx, { action: `event.${event.type}`, ...scope, entityType: "provider_event", entityId: row.id });
    return { duplicate: false, entityId };
  };
  return outer ? run(outer) : db().transaction(run);
}

async function apply(tx: Tx, scope: Scope, cardId: string, event: z.output<typeof paymentEventSchema>): Promise<string> {
  const common = { provider: event.provider, evidence: EVIDENCE[event.environment], occurredAt: new Date(event.occurredAt) };
  const purchaseId = async (providerRef: string) => {
    const [p] = await tx
      .select({ id: cardPurchases.id })
      .from(cardPurchases)
      .where(and(eq(cardPurchases.walletId, scope.walletId), eq(cardPurchases.provider, event.provider), eq(cardPurchases.providerRef, providerRef)));
    if (!p) throw notFound("purchase");
    return p.id;
  };

  switch (event.type) {
    case "purchase.pending":
    case "purchase.completed":
    case "purchase.declined": {
      const { ref: providerRef, merchant, currency: code, exchangeRate, conversionSource } = event.purchase;
      const { purchase } = await recordPurchase(
        scope,
        {
          ...common,
          cardId,
          providerRef,
          merchant,
          currency: code,
          exchangeRate,
          conversionSource,
          status: event.type.slice("purchase.".length) as "pending" | "completed" | "declined",
          amountMinor: BigInt(event.purchase.amountMinor),
          usdMicro: optional(event.purchase.usdMicro),
          conversionFeeMicro: optional(event.purchase.conversionFeeMicro),
        },
        tx,
      );
      return purchase.id;
    }
    case "refund.completed": {
      const r = event.refund;
      const { refund } = await recordRefund(
        scope,
        { ...common, providerRef: r.ref, purchaseId: await purchaseId(r.purchaseRef), amountMinor: BigInt(r.amountMinor), currency: r.currency, usdMicro: optional(r.usdMicro) },
        tx,
      );
      return refund.id;
    }
    case "purchase.reversed": {
      const r = event.reversal;
      return (await reversePurchase(scope, { ...common, providerRef: r.ref, reason: r.reason, purchaseId: await purchaseId(r.purchaseRef) }, tx)).reversal.id;
    }
    case "funding.reversed": {
      const r = event.reversal;
      const [f] = await tx
        .select({ id: cardFundings.id })
        .from(cardFundings)
        .where(and(eq(cardFundings.walletId, scope.walletId), eq(cardFundings.provider, event.provider), eq(cardFundings.providerRef, r.fundingRef)));
      if (!f) throw notFound("card funding");
      return (await reverseFunding(scope, { ...common, providerRef: r.ref, reason: r.reason, fundingId: f.id, amountMicro: BigInt(r.amountMicro) }, tx)).reversal.id;
    }
  }
}
