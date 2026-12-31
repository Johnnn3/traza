import { createHmac, randomBytes } from "node:crypto";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { forgetAnswers } from "@/server/vibed/cards-provider";

/**
 * A made-up stand-in for Vibed's sandbox, written from Vibed's public API
 * documentation. It exists only in these tests, and no answer in it was ever
 * given by Vibed. Passing tests show that TRAZA does the right thing if the
 * documentation is right. They don't show that it works with the real sandbox.
 */
export const STAND_IN_KEY = "vbd_test_stand-in-key";
export const STAND_IN_SECRET = "stand-in-webhook-secret";
/** Things TRAZA must never keep, log or pass on. */
export const PAY_ADDRESS = "StandInAddressThatNobodyShouldEverSee1111111";
export const PHONE = "+14155550123";

type Fields = Record<string, unknown>;
type Payment = Fields & { id: string; status: string; purpose: string; card_type: string | null; card_id: string | null; amount_usd: number; pay_amount: number };
type Card = Fields & { id: string; status: string; type: string; activation_pending?: boolean; last4?: string; balance_usd?: number; frozen?: boolean };
type Seen = { method: string; path: string; headers: Headers; body: Fields | null };

const cents = (n: number) => Math.round(n * 100) / 100;
const newId = (kind: string) => `stand-in-${kind}-${randomBytes(6).toString("hex")}`;

export class StandInVibed {
  readonly requests: Seen[] = [];
  readonly payments = new Map<string, Payment>();
  readonly cards = new Map<string, Card>();
  readonly transactions = new Map<string, Fields[]>();
  /** The prices in Vibed's documentation, which may be out of date. */
  pricing = {
    card_issue_usd: 20.1,
    topup_fee_percent: 3,
    topup_fixed_fee_usd: 0,
    online_card: { card_issue_usd: 10.05, topup_fee_percent: 3.8, topup_fixed_fee_usd: 0.1, topup_min_usd: 5 },
  };
  /** The fee an owner of a Vibed account can add, which isn't in the price list. */
  partnerPercent = 0;
  /** What the account says about itself. Only a test key gives false. */
  livemode: unknown = false;
  /** Answers in place of everything below. */
  override: (request: Seen) => Response | Promise<Response> | undefined = () => undefined;
  private readonly repeats = new Map<string, Fields>();

  /** Stands in for `fetch`. Anything but Vibed's documented address fails, as it would without a network. */
  readonly fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    if (url.origin !== "https://vibed.cards" || !url.pathname.startsWith("/api/v1/")) throw new TypeError(`fetch failed: ${url.origin}`);
    const request: Seen = { method: init.method ?? "GET", path: url.pathname.slice("/api/v1".length), headers: new Headers(init.headers), body: init.body ? (JSON.parse(String(init.body)) as Fields) : null };
    this.requests.push(request);
    const override = await this.override(request);
    if (override) return override;
    if (request.path === "/pricing") return json(this.pricing);
    if (request.headers.get("authorization") !== `Bearer ${STAND_IN_KEY}`) return refuse(401, "UNAUTHORIZED");
    const key = request.method === "POST" ? request.headers.get("idempotency-key") : null;
    const before = key && this.repeats.get(key);
    if (before) return json(before);
    const answer = this.answer(request);
    if (answer instanceof Response) return answer;
    const body = { ...answer, livemode: this.livemode };
    if (key) this.repeats.set(key, body);
    return json(body);
  };

  private answer({ method, path, body }: Seen): Fields | Response {
    const [, area, id, action, last] = path.split("/");
    if (method === "POST" && path === "/payments") return this.openPayment(body!);
    if (method === "GET" && area === "payments") return this.payments.get(id!) ?? refuse(404, "PAYMENT_NOT_FOUND");
    if (method === "POST" && area === "sandbox" && id === "payments" && last === "pay") {
      const payment = this.payments.get(action!);
      if (!payment) return refuse(404, "PAYMENT_NOT_FOUND");
      this.pay(payment.id);
      return { ok: true };
    }
    if (method === "POST" && area === "sandbox" && id === "cards" && last === "transactions") {
      if (!this.cards.has(action!)) return refuse(404, "CARD_NOT_FOUND");
      this.buy(action!, body as { amount_usd: number; merchant: string; outcome: string });
      return { ok: true };
    }
    if (method === "GET" && path === "/balance") return { balance_usd: 987.65 };
    if (method === "GET" && path === "/cards") return { data: [...this.cards.values()].map((c) => ({ id: c.id, status: c.status, type: c.type })) };
    if (area !== "cards") return refuse(404, "NOT_FOUND");
    const card = this.cards.get(id!);
    if (!card) return refuse(404, "CARD_NOT_FOUND");
    if (method === "GET" && !action) return card.activation_pending ? { id: card.id, status: card.status, type: card.type, activation_pending: true } : card;
    if (method === "GET" && action === "transactions") return { data: this.transactions.get(card.id) ?? [] };
    if (method === "POST" && (action === "freeze" || action === "unfreeze")) {
      card.frozen = action === "freeze";
      card.status = card.frozen ? "frozen" : "active";
      return { id: card.id, status: card.status };
    }
    return refuse(404, "NOT_FOUND");
  }

  private openPayment(b: Fields): Fields | Response {
    const amount = b.amount_usd as number;
    const loaded = b.card_id ? this.cards.get(b.card_id as string) : undefined;
    if (b.type === "topup" && !loaded) return refuse(404, "CARD_NOT_FOUND");
    const online = (b.card_type ?? loaded?.type) === "online";
    if (b.type === "card" && !online && !b.phone) return refuse(400, "PHONE_REQUIRED");
    if (b.phone && !/^\+[1-9]\d{6,14}$/.test(b.phone as string)) return refuse(400, "BAD_PHONE");
    if (amount < (online ? 5 : b.type === "card" ? 10 : 9)) return refuse(400, "BAD_AMOUNT");
    const p = online ? this.pricing.online_card : this.pricing;
    const price = cents((b.type === "card" ? p.card_issue_usd : 0) + amount + (amount * p.topup_fee_percent) / 100 + p.topup_fixed_fee_usd);
    const fee = cents((amount * this.partnerPercent) / 100);
    const id = newId("payment");
    const payment: Payment = {
      id,
      object: "payment",
      status: "waiting",
      purpose: b.type as string,
      card_type: (b.card_type as string) ?? null,
      card_id: (b.card_id as string) ?? null,
      amount_usd: amount,
      price_usd: price,
      fee_usd: fee,
      pay_amount: cents(price + fee),
      pay_currency: "USDC",
      pay_network: "solana",
      pay_address: PAY_ADDRESS,
      checkout_url: `https://vibed.cards/pay/${id}`,
      solana_pay_url: `solana:${PAY_ADDRESS}?amount=${cents(price + fee)}`,
      expires_at: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
    };
    this.payments.set(id, payment);
    return payment;
  }

  /** The payment arrives, and the card is made or loaded. A standard card still has to switch on. */
  pay(id: string) {
    const p = this.payments.get(id)!;
    p.received_usdc = p.pay_amount;
    p.status = "completed";
    if (p.purpose === "card") {
      const card: Card = { id: newId("pp_test"), status: "active", type: p.card_type ?? "standard", frozen: false, activation_pending: p.card_type !== "online" || undefined, last4: String(1000 + Math.floor(Math.random() * 9000)), balance_usd: 0 };
      this.cards.set(card.id, card);
      p.card_id = card.id;
    }
    const card = this.cards.get(p.card_id!)!;
    card.balance_usd = cents(card.balance_usd! + p.amount_usd);
    return card;
  }
  switchOn(cardId: string) {
    delete this.cards.get(cardId)!.activation_pending;
  }
  buy(cardId: string, { amount_usd, merchant, outcome }: { amount_usd: number; merchant: string; outcome: string }) {
    const card = this.cards.get(cardId)!;
    const approved = outcome === "approved";
    const entry = { id: newId("transaction"), description: merchant, amount_usd: -amount_usd, status: approved ? "success" : "declined", decline_reason: approved ? null : "Declined for the test", date: new Date().toISOString() };
    this.transactions.set(cardId, [entry, ...(this.transactions.get(cardId) ?? [])]);
    if (approved) card.balance_usd = cents(card.balance_usd! - amount_usd);
    return entry;
  }

  /** Requests of one kind, for counting them. */
  asked = (method: string, path: RegExp) => this.requests.filter((r) => r.method === method && path.test(r.path));
}

/**
 * Puts a new stand-in behind `fetch` for every test in a file and collects what
 * is logged. Whatever a test does, nothing private may turn up in the logs.
 */
export function withStandIn(give: (fresh: { vibed: StandInVibed; logged: string[] }) => void) {
  let logged: string[];
  beforeEach(() => {
    const vibed = new StandInVibed();
    logged = [];
    vi.stubGlobal("fetch", vibed.fetch);
    for (const method of ["log", "info", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation((...args) => void logged.push(args.map(String).join(" ")));
    forgetAnswers();
    give({ vibed, logged });
  });
  afterEach(() => {
    expect(logged.join("\n")).not.toMatch(new RegExp([STAND_IN_KEY, STAND_IN_SECRET, PAY_ADDRESS, PHONE.slice(1)].join("|")));
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", date: new Date().toUTCString() } });
export const refuse = (status: number, code: string) => json({ error: { code, message: "Made up for a test" } }, status);

/** A webhook as Vibed describes it: signed over the exact bytes, with the shared secret. */
export function webhook(event: Fields, { secret = STAND_IN_SECRET, signature, raw = JSON.stringify(event) }: { secret?: string; signature?: string | null; raw?: string } = {}) {
  const signed = signature === undefined ? createHmac("sha256", secret).update(raw).digest("hex") : signature;
  return new Request("http://localhost:3000/api/webhooks/vibed", {
    method: "POST",
    headers: { "content-type": "application/json", "x-vibed-event": String(event.type), "x-vibed-test": "1", ...(signed === null ? {} : { "x-vibed-signature": signed }) },
    body: raw,
  });
}
export const vibedEvent = (type: string, data: unknown, over: Fields = {}) => ({ id: newId("event"), type, created_at: new Date().toISOString(), livemode: false, data, ...over });
