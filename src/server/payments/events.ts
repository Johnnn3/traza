import { and, eq, inArray, type SQL } from "drizzle-orm";
import { z } from "zod";
import { ENVIRONMENTS, type Environment, type EvidenceStatus } from "@/lib/evidence";
import { raiseAlert } from "../alerts";
import { audit } from "../audit";
import { db, schema, type Tx } from "../db";
import { notFound } from "../errors";
import {
  closeFunding,
  confirmFunding,
  CONFIRMED_FUNDING_EVIDENCE,
  markFundingInFlight,
  pricePurchase,
  recordPurchase,
  recordRefund,
  reverseFunding,
  reversePurchase,
} from "../money-trail/engine";
import type { Scope } from "../money-trail/ledger";

const { cardFundings, cardPurchases, cards, providerEvents } = schema;

/* TRAZA's own normalised event. A provider adapter translates its webhook into
 * this shape after checking the webhook's authenticity. Objects are strict, so
 * an unexpected field (a card number, say) is rejected instead of stored. */

const digits = z.string().regex(/^\d{1,18}$/);
const ref = z.string().min(1).max(200);
const base = { eventId: ref, provider: ref, environment: z.enum(ENVIRONMENTS), cardRef: ref, occurredAt: z.iso.datetime() };
const currency = z.string().regex(/^[A-Z]{3}$/);
const conversion = {
  exchangeRate: z.string().max(40).nullable().default(null),
  conversionFeeMicro: digits.nullable().default(null),
  conversionSource: z.string().max(80).nullable().default(null),
};
/** `fundingId` is TRAZA's own id, for providers that echo back what they were sent. It finds the funding when the submit response was lost. */
const fundingTarget = { fundingRef: ref, fundingId: z.uuid().nullable().default(null) };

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
      ...conversion,
    }),
  }),
  /** The USD figure for a purchase that settled without one. */
  z.strictObject({ ...base, type: z.literal("purchase.priced"), price: z.strictObject({ purchaseRef: ref, usdMicro: digits, ...conversion }) }),
  z.strictObject({
    ...base,
    type: z.literal("refund.completed"),
    refund: z.strictObject({ ref, purchaseRef: ref, amountMinor: digits, currency, usdMicro: digits.nullable() }),
  }),
  z.strictObject({ ...base, type: z.literal("purchase.reversed"), reversal: z.strictObject({ ref, purchaseRef: ref, reason: z.string().max(200) }) }),
  z.strictObject({
    ...base,
    type: z.literal("funding.confirmed"),
    funding: z.strictObject({ ...fundingTarget, creditedMicro: digits, feeMicro: digits }),
  }),
  z.strictObject({ ...base, type: z.literal("funding.failed"), funding: z.strictObject({ ...fundingTarget, reason: z.string().max(200) }) }),
  z.strictObject({
    ...base,
    type: z.literal("funding.reversed"),
    reversal: z.strictObject({ ref, fundingRef: ref, amountMicro: digits, reason: z.string().max(200) }),
  }),
]);
export type PaymentEvent = z.input<typeof paymentEventSchema>;

const EVIDENCE: Record<Environment, EvidenceStatus> = { demo: "sample", sandbox: "sandbox_test", live: "reported_vibed" };
const optional = (v: string | null) => (v === null ? null : BigInt(v));

export type IngestResult = {
  /** This event id was handled before. Nothing was done. */
  duplicate: boolean;
  entityId?: string;
  /** Why the event was kept on record without being applied: it contradicts what is already there. */
  ignored?: string;
};

/**
 * Applies one provider event exactly once. The event row and its effects commit
 * together, so if processing fails nothing is kept and a redelivery can retry.
 * That is also what happens when an event refers to something not on record yet.
 */
export async function ingestPaymentEvent(input: PaymentEvent, outer?: Tx): Promise<IngestResult> {
  const event = paymentEventSchema.parse(input);
  const run = async (tx: Tx): Promise<IngestResult & { rowId?: string }> => {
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
    const { entityId, conflict } = await apply(tx, scope, card.id, event);

    await tx
      .update(providerEvents)
      .set({ status: conflict ? "ignored" : "processed", ignoredReason: conflict, processedAt: new Date(), walletId: scope.walletId })
      .where(eq(providerEvents.id, row.id));
    await audit(tx, {
      action: conflict ? "event.ignored" : `event.${event.type}`,
      ...scope,
      entityType: "provider_event",
      entityId: row.id,
      ...(conflict ? { detail: { type: event.type, reason: conflict } } : {}),
    });
    return { duplicate: false, entityId, ignored: conflict, rowId: row.id };
  };
  const { rowId, ...result } = await (outer ? run(outer) : db().transaction(run));
  if (result.ignored) {
    await raiseAlert({
      kind: "event_ignored",
      summary: "a provider event contradicts a settled record and wasn't applied",
      environment: event.environment,
      entityType: "provider_event",
      entityId: rowId,
      detail: { type: event.type },
    });
  }
  return result;
}

/**
 * Keeps something a provider reported that TRAZA can't apply, such as a refund
 * that doesn't name its purchase. Nothing is attributed to it. Repeating it
 * changes nothing. The payload holds TRAZA's own fields, never the provider's
 * raw answer.
 */
export async function keepUnapplied(
  scope: Scope,
  e: { provider: string; eventId: string; type: string; payload: Record<string, string | null>; reason: string },
) {
  const { reason, ...event } = e;
  await db()
    .insert(providerEvents)
    .values({ ...event, ...scope, status: "ignored", ignoredReason: reason, processedAt: new Date() })
    .onConflictDoNothing();
}

/** Which of these events are on record already, applied or not. */
export async function knownEvents(environment: Environment, provider: string, eventIds: string[]) {
  const rows = await db()
    .select({ id: providerEvents.eventId })
    .from(providerEvents)
    .where(and(eq(providerEvents.environment, environment), eq(providerEvents.provider, provider), inArray(providerEvents.eventId, eventIds)));
  return new Set(rows.map((r) => r.id));
}

type Applied = { entityId: string; conflict?: string };

async function apply(tx: Tx, scope: Scope, cardId: string, event: z.output<typeof paymentEventSchema>): Promise<Applied> {
  const common = { provider: event.provider, evidence: EVIDENCE[event.environment], occurredAt: new Date(event.occurredAt) };
  const purchaseId = async (providerRef: string) => {
    const [p] = await tx
      .select({ id: cardPurchases.id })
      .from(cardPurchases)
      .where(and(eq(cardPurchases.walletId, scope.walletId), eq(cardPurchases.provider, event.provider), eq(cardPurchases.providerRef, providerRef)));
    if (!p) throw notFound("purchase");
    return p.id;
  };
  const fundingBy = async (match: SQL | undefined) => {
    const [f] = await tx.select().from(cardFundings).where(and(eq(cardFundings.walletId, scope.walletId), eq(cardFundings.cardId, cardId), eq(cardFundings.provider, event.provider), match));
    return f;
  };
  /** The funding an outcome is about, with its provider reference filled in if we never got it. */
  const fundingFor = async (target: { fundingRef: string; fundingId: string | null }) => {
    const byRef = await fundingBy(eq(cardFundings.providerRef, target.fundingRef));
    if (byRef) return byRef;
    const byId = target.fundingId ? await fundingBy(eq(cardFundings.id, target.fundingId)) : undefined;
    if (!byId) throw notFound("card funding");
    return markFundingInFlight(scope, byId.id, { status: "processing", providerRef: target.fundingRef }, tx);
  };

  switch (event.type) {
    case "purchase.pending":
    case "purchase.completed":
    case "purchase.declined": {
      const { ref: providerRef, merchant, currency: code, exchangeRate, conversionSource } = event.purchase;
      const { purchase, conflict } = await recordPurchase(
        scope,
        {
          ...common,
          eventId: event.eventId,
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
      return { entityId: purchase.id, conflict };
    }
    case "purchase.priced": {
      const { purchaseRef, usdMicro, exchangeRate, conversionFeeMicro, conversionSource } = event.price;
      const { purchase, conflict } = await pricePurchase(
        scope,
        {
          ...common,
          eventId: event.eventId,
          purchaseId: await purchaseId(purchaseRef),
          usdMicro: BigInt(usdMicro),
          exchangeRate,
          conversionFeeMicro: optional(conversionFeeMicro),
          conversionSource,
        },
        tx,
      );
      return { entityId: purchase.id, conflict };
    }
    case "refund.completed": {
      const r = event.refund;
      const { refund } = await recordRefund(
        scope,
        { ...common, providerRef: r.ref, purchaseId: await purchaseId(r.purchaseRef), amountMinor: BigInt(r.amountMinor), currency: r.currency, usdMicro: optional(r.usdMicro) },
        tx,
      );
      return { entityId: refund.id };
    }
    case "purchase.reversed": {
      const r = event.reversal;
      const { reversal } = await reversePurchase(scope, { ...common, providerRef: r.ref, reason: r.reason, purchaseId: await purchaseId(r.purchaseRef) }, tx);
      return { entityId: reversal.id };
    }
    case "funding.confirmed": {
      const f = await fundingFor(event.funding);
      const [creditedMicro, feeMicro] = [BigInt(event.funding.creditedMicro), BigInt(event.funding.feeMicro)];
      if (f.status === "failed" || f.status === "cancelled") return { entityId: f.id, conflict: `confirmed after it was recorded as ${f.status}` };
      if (f.status === "confirmed") {
        return { entityId: f.id, conflict: f.creditedMicro === creditedMicro && f.actualFeeMicro === feeMicro ? undefined : "confirmed again with different amounts" };
      }
      await confirmFunding(scope, f.id, { creditedMicro, feeMicro, confirmedAt: common.occurredAt, evidence: CONFIRMED_FUNDING_EVIDENCE[event.environment] }, tx);
      return { entityId: f.id };
    }
    case "funding.failed": {
      const f = await fundingFor(event.funding);
      if (f.status === "confirmed") return { entityId: f.id, conflict: "reported as failed after it was confirmed" };
      if (f.status === "unresolved") return { entityId: f.id, conflict: "reported as failed after the provider said that it has the money" };
      await closeFunding(scope, f.id, { status: "failed", reason: event.funding.reason, at: common.occurredAt }, tx);
      return { entityId: f.id };
    }
    case "funding.reversed": {
      const r = event.reversal;
      const f = await fundingBy(eq(cardFundings.providerRef, r.fundingRef));
      if (!f) throw notFound("card funding");
      const { reversal } = await reverseFunding(scope, { ...common, providerRef: r.ref, reason: r.reason, fundingId: f.id, amountMicro: BigInt(r.amountMicro) }, tx);
      return { entityId: reversal.id };
    }
  }
}
