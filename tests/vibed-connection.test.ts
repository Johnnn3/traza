import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { POST as nonce } from "@/app/api/auth/nonce/route";
import { POST as verify } from "@/app/api/auth/verify/route";
import { POST as setEnvironment } from "@/app/api/session/environment/route";
import { getSession } from "@/server/auth/service";
import { closeDb, db, schema } from "@/server/db";
import { checkVibed, shape } from "@/server/vibed/check";
import { dollars, toDollars, vibed, vibedJson } from "@/server/vibed/client";
import { makeWallet } from "./helpers/factory";
import { Browser, keypair } from "./helpers/http";
import { PAY_ADDRESS, PHONE, refuse, STAND_IN_KEY, STAND_IN_SECRET, withStandIn, type StandInVibed } from "./helpers/vibed";

process.env.ENABLED_ENVIRONMENTS = "demo,sandbox,live";
process.env.VIBED_SANDBOX_API_KEY = STAND_IN_KEY;

let stand: StandInVibed;
let logged: string[];
withStandIn((fresh) => ({ vibed: stand, logged } = fresh));
afterAll(closeDb);

/** Runs `run` against a fresh copy of the server's modules, as if it had just started with these settings. */
async function startedWith<T>(settings: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
  for (const [name, value] of Object.entries(settings)) vi.stubEnv(name, value);
  vi.resetModules();
  try {
    return await run();
  } finally {
    vi.unstubAllEnvs();
    vi.resetModules();
  }
}
const configWith = (settings: Record<string, string | undefined>) => startedWith(settings, async () => (await import("@/server/config")).config());

describe("the settings for Vibed's sandbox", () => {
  it.each(["vbd_live_abc123", "vbd_test_", "Bearer vbd_test_abc", "vbd_test_abc def", "abc"])("refuse %j as a key, without repeating it", async (key) => {
    const error = (await configWith({ VIBED_SANDBOX_API_KEY: key }).catch((e: unknown) => e)) as Error;
    expect(error.message).toBe("Invalid configuration: VIBED_SANDBOX_API_KEY: must be a Vibed sandbox key, which starts with vbd_test_. TRAZA doesn't accept live keys");
  });
  it("need the key before the webhook secret means anything", async () => {
    await expect(configWith({ VIBED_SANDBOX_API_KEY: "", VIBED_SANDBOX_WEBHOOK_SECRET: STAND_IN_SECRET })).rejects.toThrow(/^Invalid configuration: VIBED_SANDBOX_WEBHOOK_SECRET: needs VIBED_SANDBOX_API_KEY as well$/);
    expect((await configWith({ VIBED_SANDBOX_API_KEY: undefined })).vibedSandbox).toBeNull();
    expect((await configWith({ VIBED_SANDBOX_API_KEY: ` ${STAND_IN_KEY} ` })).vibedSandbox).toEqual({ apiKey: STAND_IN_KEY, webhookSecret: null });
    expect((await configWith({ VIBED_SANDBOX_WEBHOOK_SECRET: STAND_IN_SECRET })).vibedSandbox).toEqual({ apiKey: STAND_IN_KEY, webhookSecret: STAND_IN_SECRET });
  });
  it("don't switch the sandbox on by themselves, and it doesn't work without them", async () => {
    expect((await configWith({ ENABLED_ENVIRONMENTS: undefined })).environments).toEqual(["demo"]);
    await startedWith({ VIBED_SANDBOX_API_KEY: "" }, async () => {
      const [{ isConnected, cardsProvider }, client] = await Promise.all([import("@/server/providers"), import("@/server/vibed/client")]);
      expect(isConnected("sandbox")).toEqual({ trading: false, cards: false });
      expect(() => cardsProvider("sandbox")).toThrow("The card service isn't connected in the Sandbox environment yet.");
      await expect(client.vibedJson({ method: "GET", path: "/cards" })).rejects.toMatchObject({ reason: "NOT_CONFIGURED" });
    });
    expect(stand.requests).toEqual([]);
  });
  it("are checked when the server starts, and a wrong one stops it", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
    const start = (key: string) => startedWith({ NEXT_RUNTIME: "nodejs", VIBED_SANDBOX_API_KEY: key }, async () => (await import("@/instrumentation")).register());
    await start(STAND_IN_KEY);
    expect([exit.mock.calls, logged]).toEqual([[], []]);
    await start("vbd_live_abc123");
    expect(exit.mock.calls).toEqual([[1]]);
    expect(logged).toEqual(["Invalid configuration: VIBED_SANDBOX_API_KEY: must be a Vibed sandbox key, which starts with vbd_test_. TRAZA doesn't accept live keys"]);
  });
});

describe("a request to Vibed", () => {
  const look = () => vibedJson({ method: "GET", path: "/cards" });
  const answerWith = (answer: () => Response | Promise<Response>) => vi.stubGlobal("fetch", vi.fn(answer));

  it("goes to Vibed's own address with the key, and never follows a redirect", async () => {
    const sent = vi.fn<typeof fetch>(async () => Response.json({ livemode: false }));
    vi.stubGlobal("fetch", sent);
    await look();
    await vibedJson({ method: "POST", path: "/payments", body: { amount_usd: 25 }, idempotencyKey: "same-key" });
    for (const [, init] of sent.mock.calls) expect(init).toMatchObject({ redirect: "error", cache: "no-store", signal: expect.any(AbortSignal), headers: { authorization: `Bearer ${STAND_IN_KEY}` } });
    expect(sent.mock.calls.map(([url, init]) => [url, init!.method, init!.body, (init!.headers as Record<string, string>)["idempotency-key"]])).toEqual([
      ["https://vibed.cards/api/v1/cards", "GET", undefined, undefined],
      ["https://vibed.cards/api/v1/payments", "POST", '{"amount_usd":25}', "same-key"],
    ]);
  });
  it.each<[string, () => Response | Promise<Response>, string]>([
    ["no answer in time", () => Promise.reject(new DOMException("took too long", "TimeoutError")), "TIMEOUT"],
    ["no connection", () => Promise.reject(new TypeError("fetch failed")), "UNREACHABLE"],
    ["more than a megabyte", () => new Response(`"${"x".repeat(1024 * 1024)}"`), "UNREADABLE_ANSWER"],
    ["something that isn't JSON", () => new Response("<html>", { status: 200 }), "UNREADABLE_ANSWER"],
    ["an error page", () => new Response("<html>", { status: 502 }), "HTTP_502"],
    ["an error that Vibed doesn't document", () => Response.json({ message: `Bearer ${STAND_IN_KEY}` }, { status: 418 }), "HTTP_418"],
    ["an error code that isn't one", () => Response.json({ error: { code: `no\n${STAND_IN_KEY}` } }, { status: 400 }), "HTTP_400"],
    ["an error code", () => refuse(400, "SOMETHING_NEW"), "SOMETHING_NEW"],
  ])("that gets %s fails with a reason, and says nothing private", async (_, answer, reason) => {
    answerWith(answer);
    const error = (await look().catch((e: unknown) => e)) as Error;
    expect(error).toMatchObject({ code: "provider_unavailable", reason, message: "We couldn't get an answer from Vibed that TRAZA can use. Try again in a moment." });
    expect(JSON.stringify(error) + String(error.stack)).not.toContain(STAND_IN_KEY);
  });
  it("passes on only the fields that were asked for", async () => {
    answerWith(() => Response.json({ livemode: false, id: "x", secret: "y" }));
    expect((await vibed({ method: "GET", path: "/cards" }, z.object({ id: z.string() }))).answer).toEqual({ id: "x" });
    expect(logged).toEqual([]);
  });
});

describe("npm run vibed:check", () => {
  const check = async (card?: "online" | "standard") => {
    const lines: string[] = [];
    const good = await checkVibed((line) => lines.push(line), card);
    const output = lines.join("\n");
    const cards = [...stand.cards.values()];
    for (const hidden of [STAND_IN_KEY, PAY_ADDRESS, PHONE, "vibed.cards/pay", ...stand.payments.keys(), ...cards.map((c) => c.id), ...cards.map((c) => c.last4!)]) expect(output).not.toContain(hidden);
    return { good, output };
  };
  it("only reads, and says what Vibed charges at the moment", async () => {
    const { good, output } = await check();
    expect(good).toBe(true);
    expect(output).toContain("ok     price of a new online card with $25.00 on it: $36.10, of which $10.05 is for the card and $1.05 for the load (3.8% plus $0.10)");
    expect(output).toContain("ok     price of a new standard card with $25.00 on it: $45.85, of which $20.10 is for the card and $0.75 for the load (3%)");
    expect(output).toContain('"balance_usd": 987.65');
    expect(stand.asked("POST", /./)).toEqual([]);
  });
  it("can take a made-up card through its whole life", async () => {
    stand.partnerPercent = 2;
    const { good, output } = await check("online");
    expect([good, output.includes("WRONG")]).toEqual([true, false]);
    for (const line of ["opening a payment: Vibed asks $36.60, which is $0.50 more than its price list says", "asking for the same payment again: Vibed gave the first one back", "with $25.00 loaded", "reading the card: active, with its last digits, balance $12.50", "both purchases are there", "unfreezing it: done"]) expect(output).toContain(line);
    // The answers themselves are shown without anything that points at the payment or the card.
    expect(output).toMatch(/"pay_address": "\(text\)"[^]*"expires_at": "a date like 0000-00-00T00:00:00.000Z"[^]*"last4": "\(text\)"[^]*"decline_reason": "Declined for the test"/);
  });
  it("shows no number that could be part of a card's details", () => {
    // Vibed documents these as text. The real answers may differ, and the output is meant to be shared.
    expect(shape({ last4: 4821, expiry: { month: 4, year: 2031 }, balance_usd: 12.5, topup_fee_percent: 3, data: [{ id: 7, amount_usd: -5 }], frozen: false, note: null })).toEqual({
      last4: "(number)", expiry: { month: "(number)", year: "(number)" }, balance_usd: 12.5, topup_fee_percent: 3, data: [{ id: "(number)", amount_usd: -5 }], frozen: false, note: null,
    });
  });
  it("says what isn't right, and stops there", async () => {
    stand.override = ({ path }) => (path === "/pricing" ? undefined : refuse(401, "UNAUTHORIZED"));
    const { good, output } = await check("online");
    expect(good).toBe(false);
    expect(output).toContain("WRONG  what the test balance looks like: Vibed doesn't accept this server's sandbox key. Whoever runs this server has to check it. (UNAUTHORIZED)");
    expect(stand.asked("POST", /./)).toEqual([]);
  });
});

describe("dollar amounts", () => {
  it("are read exactly, or not at all", () => {
    const read = (json: string) => dollars.safeParse(JSON.parse(json)).data;
    expect(["20.1", "25", "-4.2", "0", "0.000001", "36.10"].map(read)).toEqual([20_100_000n, 25_000_000n, -4_200_000n, 0n, 1n, 36_100_000n]);
    // Seven decimals, a sum that floating point got wrong, too large to be exact, and text.
    expect(["0.0000001", "0.30000000000000004", "1e21", '"25"', "null"].map(read)).toEqual(Array(5).fill(undefined));
  });
  it("are sent as the number that reads back the same", () => {
    expect([25_000_000n, 25_500_000n, 10_050_000n, 10_000n].map(toDollars)).toEqual([25, 25.5, 10.05, 0.01]);
    expect(() => toDollars(12_345_678_901_234_567_891n)).toThrow(/can't be sent/);
  });
});

describe("signing in while live is on as well", () => {
  const signIn = async (wallet = keypair()) => {
    const browser = new Browser();
    const { data } = await browser.call(nonce, { address: wallet.address });
    await browser.call(verify, { nonce: data.nonce, address: wallet.address, signature: wallet.sign(data.message) });
    const session = async () => (await getSession(browser.cookies.get("traza_session")))!;
    return { browser, wallet, session, go: (environment: string) => browser.call(setEnvironment, { environment }) };
  };
  it("leads to live, and from there to a sandbox workspace of its own for the same address", async () => {
    const me = await signIn();
    const live = await me.session();
    expect(live).toMatchObject({ environment: "live", address: me.wallet.address });
    expect((await me.go("sandbox")).status).toBe(200);
    const sandbox = await me.session();
    expect(sandbox).toMatchObject({ environment: "sandbox", address: me.wallet.address, userId: live.userId, hasVerifiedWallet: true });
    expect(sandbox.walletId).not.toBe(live.walletId);
    await me.go("live");
    expect((await me.session()).walletId).toBe(live.walletId);
    await me.go("sandbox");
    expect((await me.session()).walletId).toBe(sandbox.walletId);
  });
  it("recognises someone who only knew the sandbox until now", async () => {
    const wallet = keypair();
    const before = await makeWallet("sandbox", undefined, wallet.address);
    const me = await signIn(wallet);
    expect(await me.session()).toMatchObject({ environment: "live", userId: before.userId });
    expect(await db().select({ id: schema.wallets.id }).from(schema.wallets).where(eq(schema.wallets.userId, before.userId))).toHaveLength(2);
  });
});
