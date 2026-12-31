import { randomUUID } from "node:crypto";
import { z } from "zod";
import { CARD_KINDS, type CardKind, type CardStatus } from "@/lib/cards";
import { formatUnits, formatUsd } from "@/lib/money";
import type { CardSnapshot, FundingQuote, FundingState, FundingTarget, PaidFundings, UnclearTransaction } from "../cards/provider";
import { config } from "../config";
import { AppError } from "../errors";
import { paymentEventSchema, type PaymentEvent } from "../payments/events";
import { dollars, toDollars, vibed, VibedError, vibedRef as ref, vibedTime as time } from "./client";

/* Only fields that Vibed documents, and only those TRAZA uses. The rest of an
 * answer is dropped here. That includes the address and the checkout link of a
 * payment: nobody should be able to send real USDC to a test. */

const prices = z.object({ card_issue_usd: dollars, topup_fee_percent: dollars, topup_fixed_fee_usd: dollars });
const pricing = prices.extend({ online_card: prices.extend({ topup_min_usd: dollars }) });

const payment = z.object({
  id: ref,
  status: z.enum(["waiting", "paid", "processing", "completed", "failed", "expired", "underpaid"]),
  purpose: z.enum(["topup", "card"]),
  card_id: ref.nullish(),
  amount_usd: dollars,
  pay_amount: dollars,
  received_usdc: dollars.nullish(),
});
const openedPayment = payment.extend({ status: z.literal("waiting"), pay_currency: z.literal("USDC"), pay_network: z.literal("solana"), expires_at: time });

const card = z.object({
  id: ref,
  status: z.enum(["issuing", "active", "frozen", "closed", "failed"]),
  activation_pending: z.boolean().nullish(),
  frozen: z.boolean().nullish(),
  last4: z.string().nullish(),
  balance_usd: dollars.nullish(),
  balance_as_of: time.nullish(),
});

const transactions = z.object({ data: z.array(z.unknown()) });
const transaction = z.object({ id: ref, description: z.string(), amount_usd: dollars, status: z.string(), decline_reason: z.string().nullish(), date: time });
/** Enough to keep a note of an entry that can't be read in full. */
const anyTransaction = z.object({
  id: ref,
  amount_usd: dollars.nullable().catch(null),
  status: z.string().max(60).catch("unreadable"),
  date: time.transform((d) => new Date(d)).nullable().catch(null),
});

/** Vibed's documented minimums for a standard card. An online card's comes with its prices. Vibed has the last word either way. */
const FIRST_LOAD_MICRO = 10_000_000n;
const LATER_LOAD_MICRO = 9_000_000n;
const CENT = 10_000n;

const MINUTE = 60_000;
/** Vibed's advice is to ask every few seconds while someone pays. After half an hour, once a minute is enough. */
const askAgainAfter = (since: Date) => (Date.now() - since.getTime() > 30 * MINUTE ? MINUTE : 5_000);
/** A new card takes about 30 seconds to switch on in the sandbox. */
const ASK_ABOUT_CARD_AFTER = 15_000;

/** The latest answers, so that several open pages cost Vibed one request. */
const recent = new Map<string, { until: number; answer: Promise<unknown> }>();
function shared<T>(key: string, forMs: number, ask: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const known = recent.get(key);
  if (known && known.until > now) return known.answer as Promise<T>;
  for (const [k, entry] of recent) if (entry.until <= now) recent.delete(k);
  const answer = ask();
  recent.set(key, { until: now + forMs, answer });
  return answer;
}
/** For when Vibed says that something has changed, or TRAZA just changed it. */
export const forgetAnswers = () => recent.clear();

const askCard = (cardRef: string) => vibed({ method: "GET", path: `/cards/${encodeURIComponent(cardRef)}` }, card);
const postToCard = (cardRef: string, action: string) => vibed({ method: "POST", path: `/cards/${encodeURIComponent(cardRef)}/${action}`, idempotencyKey: randomUUID() }, z.object({}));

function statusOf(c: z.output<typeof card>): CardStatus {
  if (c.status === "failed" || c.status === "closed" || c.status === "issuing") return c.status;
  if (c.activation_pending) return "activating";
  return c.frozen || c.status === "frozen" ? "frozen" : "active";
}

/** The sandbox was reset, so the thing TRAZA asked about is gone. */
const isGone = (e: unknown, reason: "CARD_NOT_FOUND" | "PAYMENT_NOT_FOUND") => e instanceof VibedError && e.reason === reason;

const kindOf = (target: FundingTarget): CardKind => ("issue" in target ? target.issue.kind : (target.kind ?? "standard"));

/**
 * Vibed's Cards API in its sandbox, where nothing real happens. People pay
 * Vibed themselves, and Vibed makes or loads the card once it has the money.
 */
export class VibedSandboxCards implements PaidFundings {
  readonly id = "vibed";
  readonly environment = "sandbox" as const;
  readonly canFreeze = true;
  readonly issues = CARD_KINDS;

  isConfigured() {
    return config().vibedSandbox !== null;
  }

  async getCard({ ref: cardRef }: { ref: string }): Promise<CardSnapshot> {
    let found: Awaited<ReturnType<typeof askCard>>;
    try {
      found = await askCard(cardRef);
    } catch (e) {
      if (isGone(e, "CARD_NOT_FOUND")) return { ref: cardRef, status: "closed", last4: null, currency: "USD", balanceMicro: null, balanceAsOf: new Date() };
      throw e;
    }
    const { answer: c, at } = found;
    const last4 = c.last4 && /^\d{4}$/.test(c.last4) ? c.last4 : null;
    const status = statusOf(c);
    return {
      ref: c.id,
      // Without its last digits it can't be shown as ready yet.
      status: status === "active" && !last4 ? "activating" : status,
      last4,
      currency: "USD",
      balanceMicro: c.balance_usd ?? null,
      balanceAsOf: c.balance_as_of ? new Date(c.balance_as_of) : at,
    };
  }

  async setFrozen({ ref: cardRef, frozen }: { ref: string; frozen: boolean }) {
    await postToCard(cardRef, frozen ? "freeze" : "unfreeze");
  }

  /** What Vibed charges this account right now. Prices are never kept or assumed. */
  private async prices(kind: CardKind) {
    // They are public and about no account in particular, so the answer may not be marked as a test.
    const { answer } = await vibed({ method: "GET", path: "/pricing" }, pricing, { sameInLive: true });
    return kind === "online" ? { ...answer.online_card, minMicro: answer.online_card.topup_min_usd } : { ...answer, minMicro: null };
  }

  /**
   * An estimate from Vibed's price list, to the nearest cent. A fee that the
   * owner of the Vibed account adds isn't on that list. Only an opened payment
   * has the exact price.
   */
  async quoteFunding(creditMicro: bigint, target: FundingTarget): Promise<FundingQuote> {
    const p = await this.prices(kindOf(target));
    const isNew = "issue" in target;
    const minMicro = p.minMicro ?? (isNew ? FIRST_LOAD_MICRO : LATER_LOAD_MICRO);
    if (creditMicro < minMicro) throw amountError(`Enter ${formatUsd(minMicro)} or more.`);
    if (creditMicro % CENT !== 0n) throw amountError("Enter dollars and cents, such as 25.50.");
    // The percentage has six decimals too: credit × percent ÷ 100 ÷ 10^6, rounded to whole cents.
    const scale = 100n * 1_000_000n * CENT;
    const percentMicro = ((creditMicro * p.topup_fee_percent + scale / 2n) / scale) * CENT;
    const issueFeeMicro = isNew ? p.card_issue_usd : 0n;
    return {
      creditMicro,
      feeMicro: issueFeeMicro + percentMicro + p.topup_fixed_fee_usd,
      issueFeeMicro,
      feeDescription: `${formatUnits(p.topup_fee_percent, 6)}%${p.topup_fixed_fee_usd ? ` plus ${formatUsd(p.topup_fixed_fee_usd)}` : ""}`,
    };
  }

  async openPayment({ key, walletId, creditMicro, target }: Parameters<PaidFundings["openPayment"]>[0]) {
    const quote = await this.quoteFunding(creditMicro, target);
    const { answer: p } = await vibed(
      {
        method: "POST",
        path: "/payments",
        idempotencyKey: key,
        body: {
          ...("issue" in target
            ? { type: "card", card_type: target.issue.kind, ...(target.issue.kind === "standard" ? { phone: target.issue.phone } : {}) }
            : { type: "topup", card_id: target.ref }),
          amount_usd: toDollars(creditMicro),
          // TRAZA's own id for the workspace. It says nothing about the person.
          client_ref: walletId,
        },
      },
      openedPayment,
    );
    const feeMicro = p.pay_amount - p.amount_usd;
    if (p.amount_usd !== creditMicro || feeMicro < quote.issueFeeMicro) throw new VibedError("UNEXPECTED_ANSWER");
    return { ...quote, feeMicro, ref: p.id, expiresAt: new Date(p.expires_at) };
  }

  async getFundingStatus({ ref: paymentRef, since }: { ref: string | null; since: Date }): Promise<FundingState> {
    if (!paymentRef) return { state: "unknown" };
    const ask = () => vibed({ method: "GET", path: `/payments/${encodeURIComponent(paymentRef)}` }, payment);
    let found: Awaited<ReturnType<typeof ask>>;
    try {
      found = await shared(`payment:${paymentRef}`, askAgainAfter(since), ask);
    } catch (e) {
      // No real money was in it. For real money, this would have to be "unknown".
      if (isGone(e, "PAYMENT_NOT_FOUND")) return { ref: paymentRef, state: "failed", reason: "Vibed's sandbox no longer has this payment. It was probably reset." };
      throw e;
    }
    const { answer: p } = found;
    const about = { ref: p.id, cardRef: p.card_id ?? undefined };
    const receivedMicro = p.received_usdc && p.received_usdc > 0n ? p.received_usdc : null;
    const held = (reason: string): FundingState => ({ ...about, state: "unresolved", reason, receivedMicro });
    const cancelled = "Vibed received the payment but couldn't make or load the card.";

    switch (p.status) {
      case "waiting":
        return { ...about, state: "awaiting_payment" };
      case "paid":
      case "processing":
        return { ...about, state: "processing" };
      case "completed": {
        let at = found.at;
        if (p.purpose === "card") {
          // Until a new card is switched on, Vibed can still cancel it and keep the money.
          if (!p.card_id) return { ...about, state: "unknown" };
          const made = await shared(`card:${p.card_id}`, ASK_ABOUT_CARD_AFTER, () => askCard(p.card_id!));
          const status = statusOf(made.answer);
          if (status === "failed") return held(cancelled);
          if (status === "issuing" || status === "activating") return { ...about, state: "processing" };
          at = made.at;
        }
        return { ...about, state: "confirmed", at, creditedMicro: p.amount_usd, feeMicro: p.pay_amount - p.amount_usd };
      }
      case "failed":
        return held(cancelled);
      case "underpaid":
        return held("Less than the full amount arrived, so Vibed didn't load the card.");
      case "expired":
        return receivedMicro === null ? { ...about, state: "failed", reason: "This payment expired before anyone paid it." } : held("The payment arrived after it had expired, so Vibed didn't load the card.");
    }
  }

  /**
   * Purchases that Vibed's list describes completely. Vibed doesn't document
   * how a refund or a top-up is told apart, or which purchase a refund belongs
   * to, so everything else is only noted.
   */
  async listTransactions({ ref: cardRef }: { ref: string }) {
    const events: PaymentEvent[] = [];
    const unclear: UnclearTransaction[] = [];
    const list = await vibed({ method: "GET", path: `/cards/${encodeURIComponent(cardRef)}/transactions` }, transactions).catch((e: unknown) => {
      if (isGone(e, "CARD_NOT_FOUND")) return null;
      throw e;
    });
    for (const item of list?.answer.data ?? []) {
      const event = purchaseFrom(item, { provider: this.id, cardRef });
      if (event) {
        events.push(event);
        continue;
      }
      const other = anyTransaction.safeParse(item).data;
      if (other) unclear.push({ ref: other.id, status: other.status, amountMicro: other.amount_usd, at: other.date });
      else console.error("Vibed listed a card transaction without an id");
    }
    return { events: events.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt)), unclear };
  }
}

const amountError = (message: string) => new AppError("validation", message, { amount: message });

function purchaseFrom(item: unknown, from: { provider: string; cardRef: string }): PaymentEvent | null {
  const parsed = transaction.safeParse(item);
  if (!parsed.success) return null;
  const t = parsed.data;
  const completed = t.status === "success" && !t.decline_reason && t.amount_usd < 0n;
  const declined = t.status !== "success" && !!t.decline_reason;
  const usdMicro = t.amount_usd < 0n ? -t.amount_usd : t.amount_usd;
  if (!(completed || declined) || usdMicro === 0n || usdMicro % CENT !== 0n) return null;
  const event: PaymentEvent = {
    ...from,
    environment: "sandbox",
    eventId: `transaction:${t.id}:${t.status}`,
    occurredAt: new Date(t.date).toISOString(),
    type: completed ? "purchase.completed" : "purchase.declined",
    purchase: {
      ref: t.id,
      merchant: t.description,
      amountMinor: `${usdMicro / CENT}`,
      // The field is named amount_usd. Vibed doesn't say what currency the shop charged.
      currency: "USD",
      usdMicro: `${usdMicro}`,
      conversionSource: "Vibed reports US dollars only, not the shop's own currency",
    },
  };
  // For example, a description that looks like it has a card number in it.
  return paymentEventSchema.safeParse(event).success ? event : null;
}
