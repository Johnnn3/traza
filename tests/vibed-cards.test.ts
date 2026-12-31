import { randomUUID } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import { afterAll, describe, expect, it, vi } from "vitest";
import { POST as startDemo } from "@/app/api/auth/demo/route";
import { POST as nonce } from "@/app/api/auth/nonce/route";
import { POST as verify } from "@/app/api/auth/verify/route";
import { POST as freeze } from "@/app/api/card/freeze/route";
import { POST as syncFundingRoute } from "@/app/api/card/fundings/[id]/sync/route";
import { POST as quoteRoute } from "@/app/api/card/fundings/quote/route";
import { POST as startRoute } from "@/app/api/card/fundings/route";
import { POST as syncCardRoute } from "@/app/api/card/sync/route";
import { POST as demoPurchase } from "@/app/api/demo/purchases/route";
import { POST as history } from "@/app/api/demo/history/route";
import { POST as payRoute } from "@/app/api/sandbox/fundings/[id]/pay/route";
import { POST as purchaseRoute } from "@/app/api/sandbox/purchases/route";
import { POST as setEnvironment } from "@/app/api/session/environment/route";
import { GET as tokens } from "@/app/api/tokens/route";
import { getSession } from "@/server/auth/service";
import { findCard } from "@/server/cards/service";
import { closeDb, db, schema } from "@/server/db";
import { reconcile, scopeOf } from "@/server/money-trail/ledger";
import { getSummary, listTrails } from "@/server/money-trail/queries";
import { cardsProvider, isConnected, register } from "@/server/providers";
import { DEFAULT_PRIVACY, toPublicReceipt } from "@/server/receipts/projection";
import { forgetAnswers, VibedSandboxCards } from "@/server/vibed/cards-provider";
import { Browser, keypair } from "./helpers/http";
import { PAY_ADDRESS, PHONE, refuse, STAND_IN_KEY, withStandIn, type StandInVibed } from "./helpers/vibed";

process.env.ENABLED_ENVIRONMENTS = "demo,sandbox";
process.env.VIBED_SANDBOX_API_KEY = STAND_IN_KEY;

const { auditLogs, cardFundings, cardPurchases, cards, providerEvents, wallets } = schema;
const dollars = (n: number) => `${Math.round(n * 1_000_000)}`;

let vibed: StandInVibed;
let logged: string[];
withStandIn((fresh) => ({ vibed, logged } = fresh));
afterAll(closeDb);

/** Someone who signed in to the sandbox with a wallet of their own. */
async function tester() {
  const [browser, wallet] = [new Browser(), keypair()];
  const { data } = await browser.call(nonce, { address: wallet.address });
  expect((await browser.call(verify, { nonce: data.nonce, address: wallet.address, signature: wallet.sign(data.message) })).status).toBe(200);
  const session = (await getSession(browser.cookies.get("traza_session")))!;
  const scope = scopeOf(session);
  const ask = async (amount: number, kind?: "online" | "standard") => (await browser.call(quoteRoute, { amountMicro: dollars(amount), ...(kind ? { newCard: { kind } } : {}) })) as { status: number; data: { quote: Record<string, string>; error: { message: string; fields: Record<string, string> } } };
  return {
    browser,
    wallet,
    session,
    scope,
    ask,
    /** Reviews, then confirms what was shown. */
    async start(amount: number, kind?: "online" | "standard", over: object = {}) {
      const { data: review } = await ask(amount, kind);
      const newCard = kind && { kind, ...(kind === "standard" ? { phone: PHONE } : {}) };
      return browser.call(startRoute, { amountMicro: dollars(amount), expectedFeeMicro: review.quote.feeMicro, idempotencyKey: randomUUID(), ...(newCard ? { newCard } : {}), ...over });
    },
    pay: (id: string) => browser.call(payRoute, undefined, { params: { id } }),
    async look(id: string) {
      forgetAnswers();
      return (await browser.call(syncFundingRoute, undefined, { params: { id } })).data.funding as Record<string, string | null>;
    },
    /** A finished test card with this much on it. */
    async withCard(amount = 50) {
      const { data } = await this.start(amount, "online");
      expect((await this.pay(data.funding.id)).data.funding.status).toBe("confirmed");
      return (await findCard(scope))!;
    },
    card: () => findCard(scope),
    fundings: () => db().select().from(cardFundings).where(eq(cardFundings.walletId, scope.walletId)).orderBy(asc(cardFundings.seq)),
    purchases: () => db().select().from(cardPurchases).where(eq(cardPurchases.walletId, scope.walletId)).orderBy(asc(cardPurchases.seq)),
    events: () => db().select().from(providerEvents).where(eq(providerEvents.walletId, scope.walletId)),
  };
}
type Tester = Awaited<ReturnType<typeof tester>>;
/** Every row of every table, as text. */
async function everythingStored() {
  const { rows } = await db().execute<{ name: string }>(sql`select table_name as name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'`);
  const parts = await Promise.all(rows.map(async ({ name }) => (await db().execute<{ all: string }>(sql`select coalesce(string_agg(to_jsonb(x)::text, ' '), '') as "all" from ${sql.identifier(name)} x`)).rows[0]!.all));
  return parts.join(" ");
}
const paymentOf = async (t: Tester) => vibed.payments.get((await t.fundings()).at(-1)!.providerRef!)!;

describe("the review of a new card", () => {
  it("shows the price of the card apart from the fee for the load, as Vibed's price list has it now", async () => {
    const t = await tester();
    expect((await t.ask(25, "online")).data.quote).toMatchObject({ creditMicro: dollars(25), issueFeeMicro: dollars(10.05), feeMicro: dollars(10.05 + 1.05), feeDescription: "3.8% plus $0.10", attributedMicro: "0" });
    expect((await t.ask(25, "standard")).data.quote).toMatchObject({ issueFeeMicro: dollars(20.1), feeMicro: dollars(20.1 + 0.75), feeDescription: "3%" });
    // No price is written down in TRAZA, so a new one counts at once.
    vibed.pricing = { ...vibed.pricing, card_issue_usd: 7.25, topup_fee_percent: 1.5, topup_fixed_fee_usd: 0.2 };
    expect((await t.ask(25, "standard")).data.quote).toMatchObject({ issueFeeMicro: dollars(7.25), feeMicro: dollars(7.25 + 0.38 + 0.2), feeDescription: "1.5% plus $0.20" });
    expect(vibed.payments.size).toBe(0);
  });
  it("explains amounts Vibed doesn't take, and says nothing about a price it can't get", async () => {
    const t = await tester();
    expect((await t.ask(4, "online")).data.error.fields).toEqual({ amount: "Enter $5.00 or more." });
    expect((await t.ask(9.5, "standard")).data.error.fields).toEqual({ amount: "Enter $10.00 or more." });
    expect((await t.ask(25.005, "online")).data.error.fields).toEqual({ amount: "Enter dollars and cents, such as 25.50." });
    vibed.override = ({ path }) => (path === "/pricing" ? refuse(503, "UNAVAILABLE") : undefined);
    expect(await t.ask(25, "online")).toMatchObject({ status: 503, data: { error: { message: "Vibed is busy at the moment. Wait a minute, then try again." } } });
  });
});

describe("getting a test card", () => {
  it("waits for a payment, then has a card with the money on it", async () => {
    const t = await tester();
    const started = await t.start(25, "online");
    expect(started.data.funding).toMatchObject({ status: "awaiting_payment", evidence: "pending", requestedMicro: dollars(25), estimatedFeeMicro: dollars(11.1), issueFeeMicro: dollars(10.05), creditedMicro: null });
    expect(await t.card()).toMatchObject({ status: "issuing", kind: "online", providerRef: null, last4: null, balanceMicro: null, balanceAsOf: null });
    // Waiting isn't paying. Asking again changes nothing.
    expect((await t.look(started.data.funding.id)).status).toBe("awaiting_payment");
    expect((await getSummary(t.scope)).card).toMatchObject({ held: 0n });

    const paid = await t.pay(started.data.funding.id);
    expect(paid.data.funding).toMatchObject({ status: "confirmed", evidence: "sandbox_test", creditedMicro: dollars(25), actualFeeMicro: dollars(11.1) });
    expect(await t.card()).toMatchObject({ status: "active", balanceMicro: 25_000_000n, last4: expect.stringMatching(/^\d{4}$/) });
    expect((await getSummary(t.scope)).card).toMatchObject({ held: 25_000_000n, heldUnattributed: 25_000_000n });
    expect(await reconcile(t.scope)).toEqual([]);

    // What was sent to Vibed: the choice, the amount and TRAZA's own id for the workspace.
    const [request] = vibed.asked("POST", /^\/payments$/);
    expect(request!.body).toEqual({ type: "card", card_type: "online", amount_usd: 25, client_ref: t.scope.walletId });
    expect(request!.headers.get("idempotency-key")).toMatch(new RegExp(`^${t.scope.walletId}:`));
    // Nobody can be led to send real USDC to a test.
    expect(started.text + paid.text).not.toMatch(new RegExp(`${PAY_ADDRESS}|checkout|solana:`));
  });
  it("counts a standard card's money only once the card is switched on, and keeps no phone number", async () => {
    const t = await tester();
    const { data } = await t.start(25, "standard");
    expect((await t.pay(data.funding.id)).data.funding.status).toBe("processing");
    expect(await t.card()).toMatchObject({ status: "activating", providerRef: expect.stringMatching(/^stand-in-pp_test/), last4: null });
    expect((await t.look(data.funding.id)).status).toBe("processing");
    expect((await getSummary(t.scope)).card).toMatchObject({ held: 0n });

    vibed.switchOn((await paymentOf(t)).card_id!);
    expect(await t.look(data.funding.id)).toMatchObject({ status: "confirmed", creditedMicro: dollars(25), actualFeeMicro: dollars(20.85) });
    expect(await t.card()).toMatchObject({ status: "active", balanceMicro: 25_000_000n });
    expect(vibed.asked("POST", /^\/payments$/)[0]!.body).toMatchObject({ phone: PHONE });
    const stored = await everythingStored();
    for (const secret of [PHONE, PHONE.slice(1), PAY_ADDRESS, STAND_IN_KEY, "vibed.cards/pay"]) expect(stored).not.toContain(secret);
  });
  it("needs a phone number for a standard card, and shows what is wrong with one", async () => {
    const t = await tester();
    const attempt = (newCard: object) => t.start(25, "standard", { newCard });
    expect(await attempt({ kind: "standard" })).toMatchObject({ status: 422 });
    expect((await attempt({ kind: "standard", phone: "555 0123" })).data.error.fields).toEqual({ "newCard.phone": "Enter a mobile number with its country code, such as +14155550123." });
    expect((await attempt({ kind: "online", phone: PHONE })).status).toBe(422);
    vibed.override = ({ method }) => (method === "POST" ? refuse(400, "CARDHOLDER_REJECTED") : undefined);
    expect(await attempt({ kind: "standard", phone: "+1 (415) 555-0123" })).toMatchObject({ status: 422, data: { error: { fields: { phone: "The card issuer didn't accept this number. Check it, or use another one." } } } });
    expect(await t.fundings()).toEqual([]);
    expect(await t.card()).toBeUndefined();
  });
  it("asks again when the exact price isn't what was shown, without opening a second payment", async () => {
    const t = await tester();
    // A fee of the account's own isn't in the price list, so only the payment has it.
    vibed.partnerPercent = 2;
    const key = randomUUID();
    const first = await t.start(25, "online", { idempotencyKey: key });
    expect(first).toMatchObject({ status: 409, data: { error: { message: "The fee changed since you reviewed it. Review the new total and confirm again.", fields: { feeMicro: dollars(11.6), issueFeeMicro: dollars(10.05) } } } });
    expect([await t.fundings(), await t.card()]).toEqual([[], undefined]);
    const second = await t.start(25, "online", { idempotencyKey: key, expectedFeeMicro: first.data.error.fields.feeMicro });
    expect(second.data.funding).toMatchObject({ status: "awaiting_payment", estimatedFeeMicro: dollars(11.6), issueFeeMicro: dollars(10.05) });
    expect(vibed.payments.size).toBe(1);
  });
  it("happens once, however often and however fast it is asked for", async () => {
    const t = await tester();
    const same = { idempotencyKey: randomUUID() };
    const repeats = await Promise.all([t.start(25, "online", same), t.start(25, "online", same), t.start(25, "online", same)]);
    expect(new Set(repeats.map((r) => r.data.funding.id)).size).toBe(1);
    expect([vibed.payments.size, (await t.fundings()).length]).toEqual([1, 1]);

    const other = await tester();
    const rivals = await Promise.all([other.start(25, "online"), other.start(25, "online"), other.start(30, "standard")]);
    expect(rivals.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect(rivals.find((r) => r.status === 409)!.data.error.message).toBe("You already have a card.");
    expect([(await other.fundings()).length, (await db().select().from(cards).where(eq(cards.walletId, other.scope.walletId))).length]).toEqual([1, 1]);
  });
});

describe("a payment that doesn't work out", () => {
  it.each([
    ["failed", { status: "failed", received_usdc: 36.1 }, dollars(36.1)],
    ["failed without saying how much arrived", { status: "failed" }, null],
    ["underpaid", { status: "underpaid", received_usdc: 20 }, dollars(20)],
    ["expired although money arrived", { status: "expired", received_usdc: 36.1 }, dollars(36.1)],
  ])("%s: Vibed has the money, so it's unresolved and never on the card", async (_, outcome, received) => {
    const t = await tester();
    const { data } = await t.start(25, "online");
    Object.assign(await paymentOf(t), outcome);
    expect(await t.look(data.funding.id)).toMatchObject({ status: "unresolved", receivedMicro: received, creditedMicro: null });
    const { card } = await getSummary(t.scope);
    expect(card).toMatchObject({ held: 0n, unresolved: BigInt(received ?? dollars(36.1)) });
    expect(await reconcile(t.scope)).toEqual([]);
    expect(logged.join()).toContain('"kind":"funding_unresolved"');
    // The card was never made, so its owner can start again.
    expect((await t.card())!.status).toBe("failed");
    expect((await t.start(25, "online")).data.funding.status).toBe("awaiting_payment");
  });
  it("expired and never paid: everything is given back, and nothing is unresolved", async () => {
    const t = await tester();
    const { data } = await t.start(25, "online");
    (await paymentOf(t)).status = "expired";
    expect(await t.look(data.funding.id)).toMatchObject({ status: "failed", failureReason: "This payment expired before anyone paid it." });
    expect((await getSummary(t.scope)).card).toMatchObject({ held: 0n, unresolved: 0n });
    expect((await t.card())!.status).toBe("failed");
  });
  it("paid for a card that is cancelled because it never switched on: unresolved", async () => {
    const t = await tester();
    const { data } = await t.start(25, "standard");
    await t.pay(data.funding.id);
    const payment = await paymentOf(t);
    // Vibed describes the card as failed, and may still call the payment completed.
    vibed.cards.set(payment.card_id!, { id: payment.card_id!, status: "failed", type: "standard" });
    expect(await t.look(data.funding.id)).toMatchObject({ status: "unresolved", failureReason: "Vibed received the payment but couldn't make or load the card." });
    expect((await t.card())!.status).toBe("failed");
    expect(await reconcile(t.scope)).toEqual([]);
  });
  it("gone after a reset of the sandbox: closed, and so is the card", async () => {
    const t = await tester();
    const card = await t.withCard();
    const { data } = await t.start(25);
    vibed.payments.clear();
    vibed.cards.clear();
    expect(await t.look(data.funding.id)).toMatchObject({ status: "failed", failureReason: "Vibed's sandbox no longer has this payment. It was probably reset." });
    expect((await t.browser.call(syncCardRoute)).status).toBe(200);
    expect(await t.card()).toMatchObject({ id: card.id, status: "closed", balanceMicro: 50_000_000n });
    expect((await t.start(25, "online")).data.funding.status).toBe("awaiting_payment");
  });
});

describe("adding funds to a test card", () => {
  it("costs no issuance fee, and is priced for the kind of card it is", async () => {
    const t = await tester();
    await t.withCard(50);
    expect((await t.ask(20)).data.quote).toMatchObject({ issueFeeMicro: "0", feeMicro: dollars(0.86), feeDescription: "3.8% plus $0.10" });
    expect((await t.ask(20, "online")).data.error.message).toBe("You already have a card.");
    const { data } = await t.start(20);
    expect(data.funding).toMatchObject({ status: "awaiting_payment", issueFeeMicro: null });
    expect(vibed.asked("POST", /^\/payments$/).at(-1)!.body).toEqual({ type: "topup", card_id: (await t.card())!.providerRef, amount_usd: 20, client_ref: t.scope.walletId });
    expect((await t.pay(data.funding.id)).data.funding.status).toBe("confirmed");
    expect(await t.card()).toMatchObject({ status: "active", balanceMicro: 70_000_000n });
    expect((await t.pay(data.funding.id)).data.error.message).toBe("This payment isn't waiting any more.");
  });
  it("that fails after it was paid leaves the card and its money alone", async () => {
    const t = await tester();
    await t.withCard(50);
    const { data } = await t.start(20);
    Object.assign(await paymentOf(t), { status: "failed", received_usdc: 20.86 });
    expect((await t.look(data.funding.id)).status).toBe("unresolved");
    expect(await t.card()).toMatchObject({ status: "active", balanceMicro: 50_000_000n });
    expect((await getSummary(t.scope)).card).toMatchObject({ held: 50_000_000n, unresolved: 20_860_000n });
  });
});

describe("what a test card is used for", () => {
  const buy = (t: Tester, over: object = {}) => t.browser.call(purchaseRoute, { amountMinor: "1250", merchant: "Test shop", outcome: "approved", ...over });

  it("is recorded once, in US dollars, as a test that no sale paid for", async () => {
    const t = await tester();
    await t.withCard();
    expect((await buy(t)).status).toBe(200);
    expect((await buy(t, { outcome: "declined", amountMinor: "99900" })).status).toBe(200);
    for (let i = 0; i < 2; i++) await t.browser.call(syncCardRoute);
    expect(await t.purchases()).toMatchObject([
      { merchant: "Test shop", status: "completed", amountMinor: 1250n, currency: "USD", usdMicro: 12_500_000n, evidence: "sandbox_test", attribution: "unattributed", exchangeRate: null, conversionSource: "Vibed reports US dollars only, not the shop's own currency" },
      { status: "declined", amountMinor: 99_900n, evidence: "sandbox_test" },
    ]);
    expect(await t.card()).toMatchObject({ balanceMicro: 37_500_000n });
    expect((await getSummary(t.scope)).card).toMatchObject({ held: 37_500_000n });
    expect(await reconcile(t.scope)).toEqual([]);

    // A receipt for it can only be a test receipt. The price of the card is part of the fees and has a figure of its own.
    const [trail] = await listTrails(t.scope);
    const receipt = (showFees: boolean) => toPublicReceipt({ number: "TZ-1", createdAt: new Date(), note: null, walletAddress: t.wallet.address, trail: trail!, privacy: { ...DEFAULT_PRIVACY, showFees } });
    expect(receipt(true)).toMatchObject({ environment: "sandbox", purchase: { evidence: "sandbox_test", attribution: "unattributed" }, fundings: [{ feeMicro: dollars(12.05), issueFeeMicro: dollars(10.05) }] });
    expect(JSON.stringify(receipt(false))).not.toMatch(/feeMicro|issueFeeMicro/);
  });
  it("isn't guessed at when Vibed's list doesn't say enough", async () => {
    const t = await tester();
    const card = await t.withCard();
    const base = { description: "Shop", status: "success", decline_reason: null, date: new Date().toISOString() };
    const id = (name: string) => `${name}-${card.providerRef}`;
    vibed.transactions.set(card.providerRef!, [
      { ...base, id: id("refund"), amount_usd: 5 },
      { ...base, id: id("waiting"), amount_usd: -5, status: "pending" },
      { ...base, id: id("fraction"), amount_usd: -5.005 },
      { ...base, id: id("number"), amount_usd: -5, description: "Card 4111 1111 1111 1111" },
      { ...base, id: id("undated"), amount_usd: -5, date: "yesterday" },
      { ...base, id: id("zero"), amount_usd: 0 },
      { description: "no id at all" },
    ]);
    for (let i = 0; i < 2; i++) expect((await t.browser.call(syncCardRoute)).status).toBe(200);
    expect(await t.purchases()).toEqual([]);
    const noted = await t.events();
    expect(noted.map((e) => e.eventId).sort()).toEqual([["fraction", "success"], ["number", "success"], ["refund", "success"], ["undated", "success"], ["waiting", "pending"], ["zero", "success"]].map(([name, status]) => `transaction:${id(name!)}:${status}`));
    for (const e of noted) expect(e).toMatchObject({ status: "ignored", ignoredReason: "the provider doesn't say enough about it" });
    // The whole number, because random ids can contain a few digits of it.
    expect(await everythingStored()).not.toMatch(/4111 1111|4111111111111111/);
    // The one that was still pending counts as soon as it's final.
    vibed.transactions.get(card.providerRef!)![1]!.status = "success";
    await t.browser.call(syncCardRoute);
    expect(await t.purchases()).toMatchObject([{ providerRef: id("waiting"), status: "completed", usdMicro: 5_000_000n }]);
    expect(await reconcile(t.scope)).toEqual([]);
  });
  it("can be stopped by freezing the card", async () => {
    const t = await tester();
    await t.withCard();
    expect((await t.browser.call(freeze, { frozen: true })).status).toBe(200);
    expect((await t.card())!.status).toBe("frozen");
    expect((await buy(t)).data.error.message).toBe("This card can't pay at the moment.");
    expect((await t.ask(20)).data.error.message).toBe("Unfreeze the card before adding funds.");
    await t.browser.call(freeze, { frozen: false });
    expect((await buy(t)).status).toBe(200);
  });
});

describe("answers from Vibed that TRAZA can't rely on", () => {
  it("are refused when they aren't marked as a test", async () => {
    const t = await tester();
    for (const livemode of [true, undefined, "false", null]) {
      vibed.livemode = livemode;
      expect(await t.start(25, "online")).toMatchObject({ status: 503 });
    }
    expect([await t.fundings(), await t.card()]).toEqual([[], undefined]);
  });
  it("leave a payment as it was, whatever goes wrong", async () => {
    const t = await tester();
    const { data } = await t.start(25, "online");
    const wrong: [string, () => Response | Promise<Response>][] = [
      ["busy", () => refuse(429, "RATE_LIMITED")],
      ["an outage", () => new Response("<html>Bad gateway</html>", { status: 502 })],
      ["not JSON", () => new Response("ok")],
      ["another shape", () => Response.json({ livemode: false, id: "x", status: "sideways", amount_usd: "25", note: "private detail" })],
      ["no connection", () => Promise.reject(new TypeError("fetch failed"))],
      ["a refused key", () => refuse(401, "UNAUTHORIZED")],
    ];
    for (const [name, answer] of wrong) {
      forgetAnswers();
      vibed.override = answer;
      expect((await t.browser.call(syncFundingRoute, undefined, { params: { id: data.funding.id } })).status, name).toBe(503);
      expect((await t.fundings())[0], name).toMatchObject({ status: "awaiting_payment" });
    }
    // The log says which fields were unexpected and nothing about what was in them.
    expect(logged.filter((l) => l.includes("documentation"))).toEqual(["Vibed's answer to GET /payments isn't what its documentation describes: status, purpose, amount_usd, pay_amount"]);
    vibed.override = () => undefined;
    expect((await t.pay(data.funding.id)).data.funding.status).toBe("confirmed");
  });
  it("can't open a payment on other terms than were asked for", async () => {
    const t = await tester();
    const open = vibed.fetch;
    for (const change of [{ amount_usd: 26 }, { pay_amount: 26 }, { pay_currency: "SOL" }, { pay_network: "base" }, { expires_at: null }]) {
      vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        const res = await open(url, init);
        return init.method === "POST" ? Response.json({ ...((await res.json()) as object), ...change }) : res;
      });
      expect((await t.start(25, "online")).status, JSON.stringify(change)).toBe(503);
    }
    expect(await t.fundings()).toEqual([]);
  });
});

describe("who gets into the sandbox", () => {
  it("is whoever proves that they hold a wallet", async () => {
    const t = await tester();
    expect(t.session).toMatchObject({ environment: "sandbox", address: t.wallet.address, hasVerifiedWallet: true });
    // Another signature by the same wallet leads back to the same place, and a forged one leads nowhere.
    const again = new Browser();
    const { data } = await again.call(nonce, { address: t.wallet.address });
    expect((await again.call(verify, { nonce: data.nonce, address: t.wallet.address, signature: keypair().sign(data.message) })).status).toBe(401);
    const { data: second } = await again.call(nonce, { address: t.wallet.address });
    await again.call(verify, { nonce: second.nonce, address: t.wallet.address, signature: t.wallet.sign(second.message) });
    expect(await getSession(again.cookies.get("traza_session"))).toMatchObject({ userId: t.session.userId, walletId: t.session.walletId });
  });
  it("isn't a visitor of the demo", async () => {
    const browser = new Browser();
    await browser.call(startDemo, { withHistory: false });
    const { status, data } = await browser.call(setEnvironment, { environment: "sandbox" });
    expect([status, data.error.message]).toEqual([403, "Sign in with a Solana wallet to use the Sandbox environment."]);
    expect(await getSession(browser.cookies.get("traza_session"))).toMatchObject({ environment: "demo" });
  });
  it("can go to the demo and back", async () => {
    const t = await tester();
    await t.withCard();
    await t.browser.call(setEnvironment, { environment: "demo" });
    expect(await getSession(t.browser.cookies.get("traza_session"))).toMatchObject({ environment: "demo", userId: t.session.userId });
    expect((await t.browser.call(setEnvironment, { environment: "sandbox" })).status).toBe(200);
    expect(await getSession(t.browser.cookies.get("traza_session"))).toMatchObject({ environment: "sandbox", walletId: t.session.walletId });
  });
});

describe("the sandbox stays apart from the demo and from live", () => {
  it("has no trading, and its card service answers for nothing else", () => {
    expect([isConnected("sandbox"), isConnected("live")]).toEqual([{ trading: false, cards: true }, { trading: false, cards: false }]);
    expect(cardsProvider("sandbox")).toMatchObject({ id: "vibed", environment: "sandbox" });
    expect(() => cardsProvider("live")).toThrow("The card service isn't connected in the Live environment yet.");
    expect(() => register("Cards", { live: new VibedSandboxCards() })).toThrow("vibed is a sandbox provider and can't be registered for live");
  });
  it("doesn't share its tools with the demo, or the demo's with it", async () => {
    const t = await tester();
    for (const [handler, body] of [[demoPurchase, { merchantId: "harbor", amountMinor: "100" }], [history, undefined]] as const) {
      const { status, data } = await t.browser.call(handler as typeof history, body);
      expect([status, data.error.message]).toEqual([403, "This action only works in the demo."]);
    }
    expect((await t.browser.call(tokens, undefined, { method: "GET" })).status).toBe(503);
    const { data } = await t.start(25, "online");
    const visitor = new Browser();
    await visitor.call(startDemo, { withHistory: false });
    expect(await visitor.call(payRoute, undefined, { params: { id: data.funding.id } })).toMatchObject({ status: 403, data: { error: { message: "This is only for the Sandbox environment." } } });
    expect((await visitor.call(purchaseRoute, { amountMinor: "100", merchant: "Shop", outcome: "approved" })).status).toBe(403);
    expect((await t.look(data.funding.id)).status).toBe("awaiting_payment");
  });
  it("doesn't let one tester touch another's payment or card", async () => {
    const [mine, theirs] = [await tester(), await tester()];
    const { data } = await mine.start(25, "online");
    expect((await theirs.pay(data.funding.id)).status).toBe(404);
    expect((await theirs.browser.call(syncFundingRoute, undefined, { params: { id: data.funding.id } })).status).toBe(404);
    expect((await theirs.browser.call(purchaseRoute, { amountMinor: "100", merchant: "Shop", outcome: "approved" })).status).toBe(404);
    expect(vibed.asked("POST", /pay$/)).toEqual([]);
  });
  it("leaves an audit trail without any of the private parts", async () => {
    const t = await tester();
    await t.withCard();
    const rows = await db().select().from(auditLogs).where(and(eq(auditLogs.walletId, t.scope.walletId), eq(auditLogs.environment, "sandbox")));
    expect(rows.map((r) => r.action)).toEqual(expect.arrayContaining(["auth.signed_in", "funding.started", "funding.confirmed"]));
    expect(rows.find((r) => r.action === "funding.started")!.detail).toMatchObject({ newCard: true, attributedMicro: "0" });
    const [wallet] = await db().select().from(wallets).where(eq(wallets.id, t.scope.walletId));
    expect(wallet).toMatchObject({ environment: "sandbox", kind: "solana", verifiedAt: expect.any(Date) });
  });
});
