import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { CARD_KINDS, type CardKind } from "@/lib/cards";
import { formatUsd } from "@/lib/money";
import { forgetAnswers, VibedSandboxCards } from "./cards-provider";
import { VibedError, vibedJson } from "./client";

/* For `npm run vibed:check`, the first thing to run with a new key. It asks
 * Vibed's sandbox what TRAZA would ask, says whether TRAZA understands the
 * answers, and shows what they look like. It doesn't touch TRAZA's records. */

/** Text that shows how Vibed's answers work and says nothing about anyone. All other text is only described. */
const SHOWN = new Set(["status", "type", "object", "purpose", "card_type", "pay_currency", "pay_network", "wallet_method", "decline_reason"]);
/** Names of prices and amounts, all of made-up money. Any other number could be part of a card's details. */
const MONEY = /usd|amount|price|fee|percent|balance/;

/** What an answer looks like, without ids, addresses, links, card numbers or names. */
export function shape(value: unknown, field = ""): unknown {
  if (Array.isArray(value)) return value.map((item) => shape(item, field));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, v]) => [name, shape(v, name)]));
  if (typeof value === "number") return MONEY.test(field) ? value : "(number)";
  if (typeof value !== "string" || SHOWN.has(field)) return value;
  return /^\d{4}-\d\d-\d\d/.test(value) ? `a date like ${value.replace(/\d/g, "0")}` : "(text)";
}

/** Something about Vibed that isn't as TRAZA expects, in words that can be shown. */
class Surprise extends Error {}
const expected = (is: boolean, otherwise: string) => {
  if (!is) throw new Surprise(otherwise);
};

const AMOUNT = 25_000_000n;
/** From Vibed's documentation. It's a number that is never given to anyone. */
const PHONE = "+14155550123";
const PATIENCE_MS = 90_000;

/**
 * Only reads, unless `card` names a kind of card. Then it also makes, loads and
 * uses one made-up card of that kind in Vibed's sandbox. No real money moves.
 * Returns whether everything was as expected.
 */
export async function checkVibed(print: (line: string) => void, card?: CardKind): Promise<boolean> {
  const provider = new VibedSandboxCards();
  let good = true;

  async function step<T>(what: string, run: () => Promise<T>, say: (result: T) => string): Promise<T | null> {
    try {
      const result = await run();
      print(`ok     ${what}: ${say(result)}`);
      return result;
    } catch (e) {
      good = false;
      print(`WRONG  ${what}: ${e instanceof VibedError ? `${e.message} (${e.reason})` : e instanceof Surprise ? e.message : (e as Error).name}`);
      return null;
    }
  }
  const look = (what: string, path: string) =>
    step(`what ${what} looks like`, async () => (await vibedJson({ method: "GET", path })).body, (body) => `\n${JSON.stringify(shape(body), null, 2)}`);
  const pretend = (path: string, body?: object) => vibedJson({ method: "POST", path, body, idempotencyKey: randomUUID() });

  for (const kind of CARD_KINDS) {
    await step(
      `price of a new ${kind} card with ${formatUsd(AMOUNT)} on it`,
      () => provider.quoteFunding(AMOUNT, { issue: { kind, phone: PHONE } }),
      (q) => `${formatUsd(q.creditMicro + q.feeMicro)}, of which ${formatUsd(q.issueFeeMicro)} is for the card and ${formatUsd(q.feeMicro - q.issueFeeMicro)} for the load (${q.feeDescription})`,
    );
  }
  await look("the price list", "/pricing");
  await look("the test balance", "/balance");
  await look("the list of test cards", "/cards");
  if (!card || !good) return good;

  const request = { key: `check:${randomUUID()}`, walletId: "traza-check", creditMicro: AMOUNT, target: { issue: { kind: card, phone: PHONE } } };
  const listed = await provider.quoteFunding(AMOUNT, request.target);
  const payment = await step("opening a payment", () => provider.openPayment(request), (p) => {
    const extra = p.feeMicro - listed.feeMicro;
    return `Vibed asks ${formatUsd(p.creditMicro + p.feeMicro)}, ${extra === 0n ? "as its price list says" : `which is ${formatUsd(extra)} more than its price list says`}`;
  });
  if (!payment) return false;
  const path = `/payments/${encodeURIComponent(payment.ref)}`;
  await step(
    "asking for the same payment again",
    async () => expected((await provider.openPayment(request)).ref === payment.ref, "Vibed opened a second payment for the same Idempotency-Key"),
    () => "Vibed gave the first one back",
  );
  await look("an unpaid payment", path);
  if (!(await step("pretending to pay", () => pretend(`/sandbox${path}/pay`), ({ status }) => `Vibed answered ${status}`))) return false;

  const paidAt = Date.now();
  const funding = await step(
    "waiting for the card",
    async () => {
      for (;;) {
        forgetAnswers();
        const now = await provider.getFundingStatus({ ref: payment.ref, since: new Date(paidAt) });
        if (now.state === "confirmed") return now;
        expected(now.state === "processing" || now.state === "awaiting_payment", `the payment ended as "${now.state}"`);
        expected(Date.now() - paidAt < PATIENCE_MS, `after ${PATIENCE_MS / 1000} seconds the payment is still "${now.state}"`);
        await wait(5_000);
      }
    },
    (f) => `ready after ${Math.round((Date.now() - paidAt) / 1000)} seconds, with ${formatUsd(f.creditedMicro)} loaded`,
  );
  await look("a paid payment", path);
  if (!funding?.cardRef) return false;

  const ref = funding.cardRef;
  const cardPath = `/cards/${encodeURIComponent(ref)}`;
  for (const [outcome, amount] of [["approved", 12.5], ["declined", 5]] as const) {
    await step(`pretending to buy something that is ${outcome}`, () => pretend(`/sandbox${cardPath}/transactions`, { amount_usd: amount, merchant: "TRAZA check", outcome }), ({ status }) => `Vibed answered ${status}`);
  }
  await look("the card", cardPath);
  await look("the list of its transactions", `${cardPath}/transactions`);
  await step("reading the card", () => provider.getCard({ ref }), (c) => `${c.status}, ${c.last4 ? "with" : "WITHOUT"} its last digits, balance ${c.balanceMicro === null ? "not given" : formatUsd(c.balanceMicro)}`);
  await step(
    "reading its transactions",
    async () => {
      const { events, unclear } = await provider.listTransactions({ ref });
      const kinds = events.map((e) => e.type);
      expected(kinds.includes("purchase.completed") && kinds.includes("purchase.declined"), `TRAZA understood ${events.length} and couldn't place ${unclear.length}, so at least one of the two purchases is missing`);
      return unclear.length;
    },
    (others) => `both purchases are there${others ? `, and ${others} more that TRAZA only keeps a note of` : ""}`,
  );
  for (const frozen of [true, false]) {
    await step(
      frozen ? "freezing the card" : "unfreezing it",
      async () => {
        await provider.setFrozen({ ref, frozen });
        const { status } = await provider.getCard({ ref });
        expected(status === (frozen ? "frozen" : "active"), `Vibed now calls it "${status}"`);
      },
      () => "done",
    );
  }
  return good;
}
