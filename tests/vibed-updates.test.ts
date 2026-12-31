import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as receive } from "@/app/api/webhooks/vibed/route";
import type { Session } from "@/server/auth/service";
import { findCard, startFunding } from "@/server/cards/service";
import { db, schema } from "@/server/db";
import { MAX_ATTEMPTS, paymentPace, runBackgroundChecks } from "@/server/jobs/background";
import { scopeOf } from "@/server/money-trail/ledger";
import { forgetAnswers } from "@/server/vibed/cards-provider";
import { simulatePayment } from "@/server/vibed/sandbox";
import { makeWallet } from "./helpers/factory";
import { ownDatabase } from "./helpers/own-database";
import { refuse, STAND_IN_KEY, STAND_IN_SECRET, withStandIn, vibedEvent, webhook, type StandInVibed } from "./helpers/vibed";

/* TRAZA hears about changes at Vibed in two ways: webhooks, and its own background checks. */

process.env.ENABLED_ENVIRONMENTS = "demo,sandbox,live";
process.env.VIBED_SANDBOX_API_KEY = STAND_IN_KEY;
process.env.VIBED_SANDBOX_WEBHOOK_SECRET = STAND_IN_SECRET;

const { cardFundings, cardPurchases, cards, operationChecks, providerEvents, sessions, users, wallets } = schema;

// Background checks work on every wallet, so this file has a database to itself.
let drop: () => Promise<void>;
beforeAll(async () => {
  drop = await ownDatabase();
});
afterAll(() => drop());

let vibed: StandInVibed;
let logged: string[];
withStandIn((fresh) => ({ vibed, logged } = fresh));

/** A sandbox workspace with a payment for a new card that nobody has made yet. */
async function waiting() {
  const [user] = await db().insert(users).values({}).returning();
  const [wallet] = await db().insert(wallets).values({ userId: user!.id, environment: "sandbox", kind: "solana", address: randomUUID(), verifiedAt: new Date() }).returning();
  const [row] = await db()
    .insert(sessions)
    .values({ tokenHash: randomUUID(), userId: user!.id, walletId: wallet!.id, environment: "sandbox", expiresAt: new Date(Date.now() + 60 * 60_000) })
    .returning();
  const session: Session = { id: row!.id, userId: user!.id, walletId: wallet!.id, environment: "sandbox", address: wallet!.address, hasVerifiedWallet: true, expiresAt: row!.expiresAt };
  const funding = await startFunding(session, { amountMicro: 25_000_000n, expectedFeeMicro: 11_100_000n, idempotencyKey: randomUUID(), newCard: { kind: "online" } });
  const ref = funding.providerRef!;
  return {
    session,
    id: funding.id,
    ref,
    scope: scopeOf(session),
    funding: async () => (await db().select().from(cardFundings).where(eq(cardFundings.id, funding.id)))[0]!,
    card: async () => (await findCard(scopeOf(session)))!,
    purchases: () => db().select().from(cardPurchases).where(eq(cardPurchases.walletId, wallet!.id)),
    /** What Vibed sends about this payment. Its amounts are wrong on purpose: TRAZA must not use them. */
    event: (type = "payment.completed", over = {}) => vibedEvent(type, { payment: { id: ref, status: type.split(".")[1], purpose: "card", card_id: null, client_ref: wallet!.id, amount_usd: 9999 } }, over),
  };
}
const send = async (event: object, options = {}) => {
  const res = await receive(webhook(event as never, options));
  return { status: res.status, body: await res.json() };
};
const rows = () => db().select().from(providerEvents);
const rowOf = async (event: { id: string }) => (await db().select().from(providerEvents).where(and(eq(providerEvents.environment, "sandbox"), eq(providerEvents.eventId, `webhook:${event.id}`))))[0];

describe("a webhook that Vibed signed", () => {
  it("makes TRAZA ask Vibed, and only that answer counts", async () => {
    const w = await waiting();
    // The event says paid, and Vibed itself doesn't.
    const early = w.event();
    expect(await send(early)).toEqual({ status: 200, body: { ok: true } });
    expect((await w.funding()).status).toBe("awaiting_payment");

    vibed.pay(w.ref);
    const event = w.event();
    expect((await send(event)).status).toBe(200);
    expect(await w.funding()).toMatchObject({ status: "confirmed", creditedMicro: 25_000_000n, actualFeeMicro: 11_100_000n, evidence: "sandbox_test" });
    expect(await w.card()).toMatchObject({ status: "active", balanceMicro: 25_000_000n });
    expect(await rowOf(event)).toMatchObject({ type: "payment.completed", status: "processed", walletId: w.scope.walletId, payload: { paymentRef: w.ref } });
  });
  it("is acted on once, however often it arrives", async () => {
    const w = await waiting();
    vibed.pay(w.ref);
    const event = w.event();
    const together = await Promise.all([send(event), send(event), send(event)]);
    expect(together.map((r) => r.status)).toEqual([200, 200, 200]);
    const asked = vibed.requests.length;
    expect((await send(event)).status).toBe(200);
    expect(vibed.requests.length).toBe(asked);
    expect((await rows()).filter((r) => r.eventId === `webhook:${event.id}`)).toHaveLength(1);
    expect((await w.funding()).status).toBe("confirmed");
  });
  it("reports trouble so that Vibed sends it again, and then works", async () => {
    const w = await waiting();
    vibed.pay(w.ref);
    const event = w.event();
    vibed.override = () => refuse(503, "PROVIDER_BUSY");
    expect((await send(event)).status).toBe(503);
    expect(await rowOf(event)).toMatchObject({ status: "received", processedAt: null });
    vibed.override = () => undefined;
    expect((await send(event)).status).toBe(200);
    expect(await rowOf(event)).toMatchObject({ status: "processed" });
    expect((await w.funding()).status).toBe("confirmed");
  });
  it.each([
    ["payment.failed", { status: "failed", received_usdc: 36.1 }, "unresolved"],
    ["payment.underpaid", { status: "underpaid", received_usdc: 3 }, "unresolved"],
    ["payment.expired", { status: "expired" }, "failed"],
  ])("%s ends the way Vibed's own record says", async (type, state, status) => {
    const w = await waiting();
    Object.assign(vibed.payments.get(w.ref)!, state);
    expect((await send(w.event(type))).status).toBe(200);
    expect((await w.funding()).status).toBe(status);
  });
  it("about a card brings in what was bought with it", async () => {
    const w = await waiting();
    await simulatePayment(w.session, w.id);
    const card = await w.card();
    vibed.buy(card.providerRef!, { amount_usd: 4.2, merchant: "Webhook shop", outcome: "approved" });
    expect(await w.purchases()).toEqual([]);
    // What the event says about the purchase isn't used, whatever it is.
    const event = vibedEvent("card.transaction", { card_id: card.providerRef, client_ref: "x", amount_usd: -1, description: "Something else" });
    expect((await send(event)).status).toBe(200);
    expect(await w.purchases()).toMatchObject([{ merchant: "Webhook shop", usdMicro: 4_200_000n, status: "completed", evidence: "sandbox_test" }]);
    // The same event again is no reason to ask again.
    const asked = vibed.requests.length;
    expect((await send(event)).status).toBe(200);
    expect(vibed.requests.length).toBe(asked);
  });
  it("is acknowledged and dropped when it isn't about anything TRAZA does", async () => {
    const before = (await rows()).length;
    for (const [type, data] of [
      ["card.otp", { card_id: "stand-in-card", code: "482913", kind: "payment_3ds" }],
      ["balance.low", { balance_usd: 12 }],
      ["something.new", { any: "thing" }],
    ] as const) expect((await send(vibedEvent(type, data))).status).toBe(200);
    // The button in Vibed's dashboard. It isn't known whether that event says livemode.
    expect((await send(vibedEvent("test.ping", {}, { livemode: undefined }))).status).toBe(200);
    expect((await rows()).length).toBe(before);
    expect(logged).toEqual([]);
    expect(vibed.requests).toEqual([]);
  });
  it("is noted and nothing more when TRAZA didn't start what it's about", async () => {
    const events = [vibedEvent("payment.completed", { payment: { id: "made-in-the-dashboard" } }), vibedEvent("card.issued", { card_id: "made-in-the-dashboard" })];
    for (const event of events) {
      expect((await send(event)).status).toBe(200);
      expect(await rowOf(event)).toMatchObject({ status: "ignored", ignoredReason: "it's about something TRAZA didn't start", walletId: null });
    }
    expect([vibed.requests, logged]).toEqual([[], []]);
  });
});

describe("a webhook TRAZA doesn't trust", () => {
  const nothingHappened = async (w: Awaited<ReturnType<typeof waiting>>, before: number) => {
    expect((await rows()).length).toBe(before);
    expect((await w.funding()).status).toBe("awaiting_payment");
  };
  it("has no signature, a wrong one, or one for other content", async () => {
    const w = await waiting();
    vibed.pay(w.ref);
    const before = (await rows()).length;
    const event = w.event();
    const raw = JSON.stringify(event);
    const attempts = [
      { signature: null },
      { signature: "" },
      { signature: "0".repeat(64) },
      { signature: "not hex" },
      { secret: `${STAND_IN_SECRET}x` },
      { secret: "" },
      // Signed over different bytes, even if they mean the same.
      { raw: `${raw} `, signature: signatureOf(raw) },
      { raw: raw.replace('"livemode":false', '"livemode":true'), signature: signatureOf(raw) },
    ];
    const asked = vibed.requests.length;
    for (const options of attempts) expect(await send(event, options), JSON.stringify(options).slice(0, 60)).toMatchObject({ status: 401, body: { error: { message: "The signature of this request isn't right." } } });
    expect(vibed.requests.length).toBe(asked);
    await nothingHappened(w, before);
    // The right one still works, in capitals too.
    expect((await send(event, { signature: signatureOf(raw).toUpperCase() })).status).toBe(200);
    expect((await w.funding()).status).toBe("confirmed");
  });
  it.each([[true], [undefined], ["false"], [0]])("doesn't say that it's a test (livemode: %j)", async (livemode) => {
    const w = await waiting();
    vibed.pay(w.ref);
    const before = (await rows()).length;
    expect((await send(w.event("payment.completed", { livemode }))).status).toBe(200);
    expect(logged.join()).toContain('"kind":"unexpected_live_event"');
    await nothingHappened(w, before);
  });
  it("is an old one being repeated", async () => {
    const w = await waiting();
    vibed.pay(w.ref);
    const before = (await rows()).length;
    const day = 24 * 60 * 60_000;
    expect(await send(w.event("payment.completed", { created_at: new Date(Date.now() - 3.1 * day).toISOString() }))).toMatchObject({ status: 400, body: { error: { message: "This event is too old." } } });
    await nothingHappened(w, before);
    // Vibed itself repeats an event for about a day.
    expect((await send(w.event("payment.completed", { created_at: new Date(Date.now() - 1.5 * day).toISOString() }))).status).toBe(200);
    expect((await w.funding()).status).toBe("confirmed");
  });
  it("isn't an event, or is far too large", async () => {
    const event = vibedEvent("payment.completed", { payment: { id: "x" } });
    const before = (await rows()).length;
    for (const raw of ["", "{", "[]", "null", JSON.stringify({ ...event, id: undefined }), JSON.stringify({ ...event, created_at: "yesterday" }), JSON.stringify({ ...event, type: "Payment Completed" }), JSON.stringify({ ...event, data: {} }), JSON.stringify({ ...event, data: { payment: { id: 5 } } })]) {
      expect((await send(event, { raw })).status, raw.slice(0, 40)).toBe(400);
    }
    expect(await send(event, { raw: `"${"x".repeat(64 * 1024)}"` })).toMatchObject({ status: 400, body: { error: { message: "This request is too large." } } });
    expect((await rows()).length).toBe(before);
  });
  it("can't reach a live card with the same reference", async () => {
    const live = await makeWallet("live");
    await db().update(cards).set({ provider: "vibed", providerRef: "same-reference" }).where(eq(cards.id, live.cardId));
    const event = vibedEvent("card.transaction", { card_id: "same-reference" });
    expect((await send(event)).status).toBe(200);
    expect(await rowOf(event)).toMatchObject({ status: "ignored", environment: "sandbox" });
    expect(vibed.requests).toEqual([]);
  });
});

describe("without the settings for it", () => {
  const { VIBED_SANDBOX_WEBHOOK_SECRET: secret, ENABLED_ENVIRONMENTS: enabled } = process.env;
  afterEach(() => {
    Object.assign(process.env, { VIBED_SANDBOX_WEBHOOK_SECRET: secret, ENABLED_ENVIRONMENTS: enabled });
    vi.resetModules();
  });
  it.each([["no secret", { VIBED_SANDBOX_WEBHOOK_SECRET: "" }], ["the sandbox switched off", { ENABLED_ENVIRONMENTS: "demo,live" }]])("there is no such address: %s", async (_, settings) => {
    Object.assign(process.env, settings);
    vi.resetModules();
    const { POST } = await import("@/app/api/webhooks/vibed/route");
    // An empty secret must not turn into a key that anyone can sign with.
    for (const options of [{}, { secret: "" }]) expect((await POST(webhook(vibedEvent("test.ping", {}), options))).status).toBe(404);
  });
});

describe("background checks", () => {
  const MINUTE = 60_000;
  beforeEach(async () => {
    // Only what a test makes itself may be due.
    await db().update(cardFundings).set({ status: "cancelled" }).where(eq(cardFundings.status, "awaiting_payment"));
    await db().update(sessions).set({ revokedAt: new Date() });
    await runBackgroundChecks();
    vibed.requests.length = 0;
  });
  const run = async () => {
    await db().update(operationChecks).set({ nextAttemptAt: new Date(Date.now() - 1) }).where(eq(operationChecks.status, "scheduled"));
    forgetAnswers();
    return runBackgroundChecks();
  };
  const check = async (id: string) => (await db().select().from(operationChecks).where(eq(operationChecks.entityId, id)))[0]!;

  it("look often at a new payment, then less often, and stop some time after it should have expired", () => {
    const start = Date.UTC(2027, 0, 1);
    const payment = { status: "awaiting_payment" as const, initiatedAt: new Date(start), paymentExpiresAt: new Date(start + 24 * 60 * MINUTE) };
    expect([0, 29, 30, 25 * 60, 25 * 60 + 1].map((minutes) => paymentPace(payment, start + minutes * MINUTE))).toEqual([MINUTE, MINUTE, 10 * MINUTE, 10 * MINUTE, null]);
    expect(paymentPace({ ...payment, status: "processing" }, start)).toBeNull();
  });
  it("wait for a payment as long as it can be paid, without calling for a person", async () => {
    const w = await waiting();
    expect((await run()).operations).toEqual({ settled: 0, retry: 1, needs_review: 0 });
    // Even in what would be the last attempt for anything else.
    await db().update(operationChecks).set({ attempts: MAX_ATTEMPTS - 1 }).where(eq(operationChecks.entityId, w.id));
    await run();
    const row = await check(w.id);
    expect(row).toMatchObject({ status: "scheduled", attempts: 0, lastResult: "awaiting_payment" });
    expect(row.nextAttemptAt.getTime() - row.updatedAt.getTime()).toBe(MINUTE);
    expect(logged).toEqual([]);

    vibed.pay(w.ref);
    expect((await run()).operations).toEqual({ settled: 1, retry: 0, needs_review: 0 });
    expect(await w.funding()).toMatchObject({ status: "confirmed", creditedMicro: 25_000_000n });
  });
  it("call for a person when a payment is still open long after it should have expired", async () => {
    const w = await waiting();
    await db().update(cardFundings).set({ paymentExpiresAt: new Date(Date.now() - 61 * MINUTE) }).where(eq(cardFundings.id, w.id));
    await run();
    expect(await check(w.id)).toMatchObject({ status: "scheduled", attempts: 1 });
    await db().update(operationChecks).set({ attempts: MAX_ATTEMPTS - 1 }).where(eq(operationChecks.entityId, w.id));
    expect((await run()).operations.needs_review).toBe(1);
    expect(logged.join()).toContain('"kind":"operation_needs_review"');
    // Nothing is given back on a guess.
    expect((await w.funding()).status).toBe("awaiting_payment");
  });
  it("find purchases that no webhook announced, for cards of people who are signed in", async () => {
    const [here, gone] = [await waiting(), await waiting()];
    for (const w of [here, gone]) await simulatePayment(w.session, w.id);
    await db().update(sessions).set({ revokedAt: new Date() }).where(eq(sessions.id, gone.session.id));
    for (const w of [here, gone]) {
      vibed.buy((await w.card()).providerRef!, { amount_usd: 3, merchant: "Quiet shop", outcome: "approved" });
      // As if ten minutes had passed.
      await db().update(cards).set({ checkedAt: new Date(Date.now() - 10 * MINUTE - 1) }).where(eq(cards.walletId, w.scope.walletId));
    }
    expect((await run()).cards).toEqual({ checked: 1, failed: 0 });
    expect(await here.purchases()).toMatchObject([{ merchant: "Quiet shop", usdMicro: 3_000_000n }]);
    expect(await gone.purchases()).toEqual([]);
    // It was looked at just now, so not again yet.
    vibed.requests.length = 0;
    expect((await run()).cards).toEqual({ checked: 0, failed: 0 });
    expect(vibed.requests).toEqual([]);
  });
  it("carry on after a card that goes wrong, and stop when Vibed itself is down", async () => {
    const people = [await waiting(), await waiting()];
    for (const w of people) await simulatePayment(w.session, w.id);
    const due = () => db().update(cards).set({ checkedAt: null });
    await due();
    let bad: string | undefined;
    vibed.override = ({ path }) => (path.startsWith("/cards/") && (bad ??= path) === path ? refuse(409, "CARD_NOT_READY") : undefined);
    expect((await run()).cards).toEqual({ checked: 1, failed: 1 });
    await due();
    vibed.requests.length = 0;
    vibed.override = () => refuse(503, "UNAVAILABLE");
    expect((await run()).cards).toEqual({ checked: 0, failed: 1 });
    expect(vibed.requests).toHaveLength(1);
    expect(logged).toEqual(Array(2).fill(expect.stringMatching(/^Background card check failed: \w+$/)));
  });
});

function signatureOf(raw: string) {
  return webhook({ type: "x" }, { raw }).headers.get("x-vibed-signature")!;
}
