import { randomBytes, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { mulDiv, sumBig, unitsToDecimal } from "@/lib/money";
import type { Session } from "../auth/service";
import { refreshCard } from "../cards/service";
import { db, schema, type Tx } from "../db";
import { AppError, notFound } from "../errors";
import { beginFunding, confirmFunding, recordSaleProceeds } from "../money-trail/engine";
import { scopeOf, withWalletLock, type Scope } from "../money-trail/ledger";
import { ingestPaymentEvent, type PaymentEvent } from "../payments/events";
import { reconcileWallet, tryReconcile } from "../wallet/reconcile";
import { CARD_BALANCE, DEMO_FEE, DEMO_MERCHANTS, USDC, type DemoMerchant } from "./data";
import { balances, credit, debit } from "./holdings";
import { submitOnce } from "./operations";
import { valueMicro } from "./trading-provider";
import { requireDemo } from "./workspace";

const { cardFundings, cardPurchases, cards, refunds, tokens, trades } = schema;
const PROVIDER = "demo-cards";
const newRef = (kind: string) => `SAMPLE-${kind}-${randomBytes(10).toString("hex")}`;

const event = (cardRef: string, at: Date) => ({ eventId: `evt-${randomUUID()}`, provider: PROVIDER, environment: "demo" as const, cardRef, occurredAt: at.toISOString() });

/** What the demo card provider reports about a merchant's USD price. usdRate is micro-USD per minor unit, so dividing by 10^4 gives USD per whole unit. */
const conversionOf = (merchant: DemoMerchant) => ({ exchangeRate: unitsToDecimal(merchant.usdRate, 4), conversionSource: "Demo card provider (sample rate)" });

function purchaseEvent(cardRef: string, merchant: DemoMerchant, amountMinor: bigint, at: Date, declined = false): PaymentEvent {
  const foreign = merchant.currency !== "USD";
  return {
    ...event(cardRef, at),
    type: declined ? "purchase.declined" : "purchase.completed",
    purchase: {
      ref: newRef("PURCHASE"),
      merchant: merchant.name,
      amountMinor: `${amountMinor}`,
      currency: merchant.currency,
      usdMicro: merchant.reportsUsd ? `${amountMinor * merchant.usdRate}` : null,
      ...(foreign && merchant.reportsUsd ? conversionOf(merchant) : {}),
    },
  };
}

/** Plays the part of the card network, then sends the result through the same event pipeline a webhook would use. */
export async function simulatePurchase(session: Session, input: { merchantId: string; amountMinor: bigint }) {
  requireDemo(session);
  const merchant = DEMO_MERCHANTS.find((m) => m.id === input.merchantId);
  if (!merchant) throw notFound("merchant");
  if (input.amountMinor <= 0n) throw new AppError("validation", "Enter an amount greater than zero.", { amount: "Enter an amount greater than zero." });
  const scope = scopeOf(session);
  const result = await withWalletLock(scope, async (tx) => {
    const card = await cardOf(tx, scope);
    const approved = card.status === "active" && (await debit(tx, scope.walletId, CARD_BALANCE, input.amountMinor * merchant.usdRate));
    const { entityId } = await ingestPaymentEvent(purchaseEvent(card.providerRef, merchant, input.amountMinor, new Date(), !approved), tx);
    return { purchaseId: entityId!, approved, reason: approved ? null : card.status === "active" ? "The card balance is too low." : "The card is frozen." };
  });
  await refreshCard(scope);
  return result;
}

/** Plays the card provider supplying the USD figure that was missing when the purchase settled. */
export async function simulatePricing(session: Session, purchaseId: string) {
  requireDemo(session);
  const scope = scopeOf(session);
  await withWalletLock(scope, async (tx) => {
    const { purchase, merchant } = await purchaseOf(tx, scope, purchaseId);
    if (!merchant || purchase.usdMicro !== null) throw new AppError("conflict", "This purchase already has a USD figure.");
    await ingestPaymentEvent(
      {
        ...event((await cardOf(tx, scope)).providerRef, new Date()),
        type: "purchase.priced",
        price: { purchaseRef: purchase.providerRef, usdMicro: `${purchase.amountMinor * merchant.usdRate}`, ...conversionOf(merchant) },
      },
      tx,
    );
  });
}

/** Sends sample USDC out of the demo wallet the way someone might from their wallet app, without telling TRAZA. */
export async function simulateTransfer(session: Session, amountMicro: bigint) {
  requireDemo(session);
  const scope = scopeOf(session);
  await submitOnce(
    { ref: newRef("TRANSFER"), walletId: scope.walletId, idempotencyKey: `transfer:${randomUUID()}`, payload: { usdc: `${amountMicro}` }, outcome: "success" },
    async (tx) => {
      if (!(await debit(tx, scope.walletId, USDC, amountMicro))) throw new AppError("validation", "The demo wallet doesn't hold that much USDC.", { amount: "You don't have enough USDC." });
    },
  );
  // Nothing above touched the Money Trail. The balance check has to notice it, as it would for a real wallet.
  return reconcileWallet(scope, "wallet_transfer");
}

async function cardOf(tx: Tx, scope: Scope) {
  const [card] = await tx.select().from(cards).where(and(eq(cards.walletId, scope.walletId), eq(cards.environment, "demo")));
  if (!card?.providerRef) throw notFound("card");
  return { ...card, providerRef: card.providerRef };
}

async function purchaseOf(tx: Tx, scope: Scope, id: string) {
  const [purchase] = await tx.select().from(cardPurchases).where(and(eq(cardPurchases.id, id), eq(cardPurchases.walletId, scope.walletId), eq(cardPurchases.environment, "demo")));
  if (!purchase) throw notFound("purchase");
  const merchant = DEMO_MERCHANTS.find((m) => m.name === purchase.merchant);
  const earlier = await tx.select().from(refunds).where(eq(refunds.purchaseId, id));
  return { purchase, merchant, rate: merchant?.usdRate ?? 10_000n, minorLeft: purchase.amountMinor - sumBig(earlier.map((r) => r.amountMinor)) };
}

export async function simulateRefund(session: Session, input: { purchaseId: string; amountMinor: bigint }) {
  requireDemo(session);
  const scope = scopeOf(session);
  await withWalletLock(scope, async (tx) => {
    const { purchase, rate } = await purchaseOf(tx, scope, input.purchaseId);
    await ingestPaymentEvent(
      {
        ...event((await cardOf(tx, scope)).providerRef, new Date()),
        type: "refund.completed",
        refund: {
          ref: newRef("REFUND"),
          purchaseRef: purchase.providerRef,
          amountMinor: `${input.amountMinor}`,
          currency: purchase.currency,
          usdMicro: purchase.usdMicro === null ? null : `${mulDiv(purchase.usdMicro, input.amountMinor, purchase.amountMinor)}`,
        },
      },
      tx,
    );
    await credit(tx, scope.walletId, CARD_BALANCE, input.amountMinor * rate);
  });
  await refreshCard(scope);
}

export async function simulatePurchaseReversal(session: Session, purchaseId: string) {
  requireDemo(session);
  const scope = scopeOf(session);
  await withWalletLock(scope, async (tx) => {
    const { purchase, rate, minorLeft } = await purchaseOf(tx, scope, purchaseId);
    await ingestPaymentEvent(
      {
        ...event((await cardOf(tx, scope)).providerRef, new Date()),
        type: "purchase.reversed",
        reversal: { ref: newRef("REVERSAL"), purchaseRef: purchase.providerRef, reason: "Simulated: the merchant voided the payment" },
      },
      tx,
    );
    await credit(tx, scope.walletId, CARD_BALANCE, minorLeft * rate);
  });
  await refreshCard(scope);
}

/** Returns whatever part of a card load hasn't been spent to the demo wallet. */
export async function simulateFundingReversal(session: Session, input: { fundingId: string; amountMicro: bigint }) {
  requireDemo(session);
  const scope = scopeOf(session);
  await withWalletLock(scope, async (tx) => {
    const [funding] = await tx.select().from(cardFundings).where(and(eq(cardFundings.id, input.fundingId), eq(cardFundings.walletId, scope.walletId)));
    if (!funding) throw notFound("card funding");
    if (!funding.providerRef) throw new AppError("conflict", "This funding has no provider reference, so the demo can't reverse it.");
    await ingestPaymentEvent(
      {
        ...event((await cardOf(tx, scope)).providerRef, new Date()),
        type: "funding.reversed",
        reversal: { ref: newRef("REVERSAL"), fundingRef: funding.providerRef, amountMicro: `${input.amountMicro}`, reason: "Simulated: the card load was returned" },
      },
      tx,
    );
    if (!(await debit(tx, scope.walletId, CARD_BALANCE, input.amountMicro))) throw new AppError("conflict", "The card balance is lower than this amount.");
    await credit(tx, scope.walletId, USDC, input.amountMicro);
  });
  await refreshCard(scope);
}

/** Fills an empty demo workspace with a week of activity, produced by the real engine. */
export async function loadSampleHistory(session: Session) {
  requireDemo(session);
  const scope = scopeOf(session);
  const start = Date.now() - 9 * 24 * 60 * 60_000;
  const at = (day: number, hour: number) => new Date(start + (day * 24 + hour) * 60 * 60_000);

  const sellSample = async (mint: string, tokenAmount: bigint, when: Date) => {
    const [token] = await db().select().from(tokens).where(and(eq(tokens.environment, "demo"), eq(tokens.mint, mint)));
    const quoted = valueMicro(tokenAmount, token!.decimals, token!.samplePricePico!);
    const net = mulDiv(quoted, 9_985n, 10_000n);
    const ref = `SAMPLE-${randomBytes(20).toString("hex")}`;
    await withWalletLock(scope, async (tx) => {
      if (!(await debit(tx, scope.walletId, mint, tokenAmount))) throw new AppError("conflict", "The demo wallet doesn't have enough left for the sample history. Reset the demo first.");
      await credit(tx, scope.walletId, USDC, net);
      const [trade] = await tx
        .insert(trades)
        .values({
          ...scope,
          tokenId: token!.id,
          side: "sell",
          status: "finalized",
          provider: "demo-trading",
          providerRef: ref,
          signature: ref,
          tokenAmount,
          quotedUsdcMicro: quoted,
          minUsdcMicro: mulDiv(quoted, 9_950n, 10_000n),
          slippageBps: 50,
          networkFeeLamports: 5_000n,
          quoteExpiresAt: when,
          actualUsdcMicro: net,
          actualTokenAmount: tokenAmount,
          submittedAt: when,
          confirmedAt: when,
          finalizedAt: when,
          evidence: "sample",
          createdAt: when,
        })
        .returning();
      await recordSaleProceeds(scope, trade!.id, tx);
    });
  };
  const fundSample = async (creditMicro: bigint, when: Date) => {
    const feeMicro = DEMO_FEE.flatMicro + mulDiv(creditMicro, DEMO_FEE.bps, 10_000n);
    const card = await db().transaction((tx) => cardOf(tx, scope));
    // There's no past balance to check, so what the sample wallet holds at this point of the story stands in for it.
    const attributableMicro = (await balances(db(), scope.walletId))[USDC] ?? 0n;
    const { funding } = await beginFunding(scope, {
      cardId: card.id,
      idempotencyKey: `sample-${randomUUID()}`,
      requestedMicro: creditMicro,
      estimatedFeeMicro: feeMicro,
      provider: PROVIDER,
      initiatedAt: when,
      attributableMicro,
      balanceCheckId: null,
    });
    await db().transaction(async (tx) => {
      await debit(tx, scope.walletId, USDC, creditMicro + feeMicro);
      await credit(tx, scope.walletId, CARD_BALANCE, creditMicro);
      await tx.update(cardFundings).set({ providerRef: newRef("LOAD") }).where(eq(cardFundings.id, funding.id));
    });
    await confirmFunding(scope, funding.id, { creditedMicro: creditMicro, feeMicro, evidence: "sample", confirmedAt: new Date(when.getTime() + 60_000) });
  };
  const buySample = (merchantId: DemoMerchant["id"], when: Date, amountMinor?: bigint) =>
    db().transaction(async (tx) => {
      const merchant = DEMO_MERCHANTS.find((m) => m.id === merchantId)!;
      const amount = amountMinor ?? merchant.suggestedMinor;
      await debit(tx, scope.walletId, CARD_BALANCE, amount * merchant.usdRate);
      return (await ingestPaymentEvent(purchaseEvent((await cardOf(tx, scope)).providerRef, merchant, amount, when), tx)).entityId!;
    });

  const [existing] = await db().select({ id: trades.id }).from(trades).where(eq(trades.walletId, scope.walletId)).limit(1);
  if (existing) throw new AppError("conflict", "Sample history can only be added to an empty demo. Reset the demo first.");

  await sellSample("demo-mint-bonk", 420_000_000_000n, at(0, 10));
  await sellSample("demo-mint-wif", 65_000_000n, at(1, 15));
  await fundSample(140_000_000n, at(2, 9));
  await buySample("kettle", at(2, 18));
  const jacket = await buySample("harbor", at(3, 13));
  // No USD figure, so the credit left at this point is set aside. The next funding isn't affected.
  await buySample("adunni", at(3, 20));
  await sellSample("demo-mint-sol", 1_100_000_000n, at(4, 11));
  await fundSample(160_000_000n, at(5, 10));
  await buySample("atelier", at(6, 16));
  await buySample("lumen", at(7, 12), 9_900n);
  await simulateRefund(session, { purchaseId: jacket, amountMinor: 2_600n });
  await refreshCard(scope);
  await tryReconcile(scope, "sample_history");
}
