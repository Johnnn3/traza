import type { WalletAccount } from "@wallet-standard/base";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it, vi } from "vitest";
import { accountLost, isRejection, signMessage, UnsupportedWalletError, type SolanaWallet } from "@/lib/wallets";
import { POST as logout } from "@/app/api/auth/logout/route";
import { POST as nonce } from "@/app/api/auth/nonce/route";
import { POST as verify } from "@/app/api/auth/verify/route";
import { GET as tokens } from "@/app/api/tokens/route";
import { POST as quote } from "@/app/api/trades/route";
import { createSignInChallenge, getSession, NONCE_TTL_MS, SESSION_TTL_MS, verifySignIn } from "@/server/auth/service";
import { closeDb, db, schema } from "@/server/db";
import { enforceLimit } from "@/server/http/rate-limit";
import { Browser, keypair, ORIGIN } from "./helpers/http";

// Wallet sign-in needs the live environment, which is off unless an operator turns it on.
process.env.ENABLED_ENVIRONMENTS = "demo,live";
afterAll(closeDb);

const sessionOf = (browser: Browser) => getSession(browser.cookies.get("traza_session"));

async function signIn(browser = new Browser(), wallet = keypair()) {
  const { data } = await browser.call(nonce, { address: wallet.address });
  const payload = { nonce: data.nonce, address: wallet.address, signature: wallet.sign(data.message) };
  return { browser, wallet, payload, message: data.message as string, res: await browser.call(verify, payload) };
}

describe("wallet sign-in", () => {
  it("creates a session for a valid signature", async () => {
    const { browser, wallet, res, message } = await signIn();
    expect(res.status).toBe(200);
    expect(message.startsWith("localhost:3000 wants you to sign in")).toBe(true);
    expect(res.headers.getSetCookie()[0]).toMatch(/HttpOnly; SameSite=Lax/);
    const session = await getSession(browser.cookies.get("traza_session"));
    expect(session).toMatchObject({ address: wallet.address, environment: "live", hasVerifiedWallet: true });
  });
  it("asks in exactly the form the sign-in standard sets, every time", async () => {
    // Phantom won't show anything else. A nonce with one odd character locks people out at random.
    const form = /^localhost:3000 wants you to sign in with your Solana account:\n[1-9A-HJ-NP-Za-km-z]{32,44}\n\n[ -~]+\n\nURI: http:\/\/localhost:3000\nVersion: 1\nChain ID: mainnet\nNonce: [a-zA-Z0-9]{8,}\nIssued At: \S+Z\nExpiration Time: \S+Z$/;
    for (let i = 0; i < 40; i++) expect((await createSignInChallenge(keypair().address)).message).toMatch(form);
  });
  it("returns the same user when the wallet signs in again", async () => {
    const wallet = keypair();
    const ids = [];
    for (let i = 0; i < 2; i++) ids.push((await getSession((await signIn(new Browser(), wallet)).browser.cookies.get("traza_session")))!.userId);
    expect(ids[0]).toBe(ids[1]);
  });
  it("rejects a signature from another key, and burns the nonce", async () => {
    const browser = new Browser();
    const wallet = keypair();
    const { data } = await browser.call(nonce, { address: wallet.address });
    const forged = await browser.call(verify, { nonce: data.nonce, address: wallet.address, signature: keypair().sign(data.message) });
    expect(forged.status).toBe(401);
    expect((await browser.call(verify, { nonce: data.nonce, address: wallet.address, signature: wallet.sign(data.message) })).status).toBe(401);
  });
  it("rejects a signature over a different message", async () => {
    const browser = new Browser();
    const wallet = keypair();
    const { data } = await browser.call(nonce, { address: wallet.address });
    const signature = wallet.sign(data.message.replace("localhost:3000", "evil.example"));
    expect((await browser.call(verify, { nonce: data.nonce, address: wallet.address, signature })).status).toBe(401);
  });
  it("rejects claiming another address with a valid signature", async () => {
    const browser = new Browser();
    const wallet = keypair();
    const { data } = await browser.call(nonce, { address: wallet.address });
    expect((await browser.call(verify, { nonce: data.nonce, address: keypair().address, signature: wallet.sign(data.message) })).status).toBe(401);
  });
  it("rejects a reused nonce, including simultaneous reuse", async () => {
    const { browser, payload } = await signIn();
    expect((await browser.call(verify, payload)).status).toBe(401);

    const wallet = keypair();
    const c = await createSignInChallenge(wallet.address);
    const attempt = () => verifySignIn({ nonce: c.nonce, address: wallet.address, signature: wallet.sign(c.message), browserToken: c.browserToken });
    const results = await Promise.allSettled([attempt(), attempt(), attempt()]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });
  it("rejects an expired nonce", async () => {
    const wallet = keypair();
    const now = new Date();
    const c = await createSignInChallenge(wallet.address, now);
    const input = { nonce: c.nonce, address: wallet.address, signature: wallet.sign(c.message), browserToken: c.browserToken };
    await expect(verifySignIn(input, new Date(now.getTime() + NONCE_TTL_MS))).rejects.toThrow(/expired/);
  });
  it("rejects a challenge started in another browser", async () => {
    const wallet = keypair();
    const { data } = await new Browser().call(nonce, { address: wallet.address });
    expect((await new Browser().call(verify, { nonce: data.nonce, address: wallet.address, signature: wallet.sign(data.message) })).status).toBe(401);
  });
  it("ties a challenge to one browser with a cookie scripts can't read, and only the latest one counts", async () => {
    const browser = new Browser();
    const wallet = keypair();
    const first = await browser.call(nonce, { address: wallet.address });
    expect(first.headers.getSetCookie()).toEqual([expect.stringMatching(/^traza_signin=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=300$/)]);
    const second = await browser.call(nonce, { address: wallet.address });
    const answer = (c: typeof first) => browser.call(verify, { nonce: c.data.nonce, address: wallet.address, signature: wallet.sign(c.data.message) });
    // The cookie now belongs to the second challenge.
    expect((await answer(first)).status).toBe(401);
    expect((await answer(second)).status).toBe(200);
    expect(browser.cookies.has("traza_signin")).toBe(false);
  });
  it.each([
    ["nothing", () => ""],
    ["text that isn't base58", () => "0OIl"],
    ["too few bytes", (sign: (m: string) => string) => sign("x").slice(0, 40)],
    ["the wrong text", (sign: (m: string) => string) => sign("Sign in to TRAZA")],
    // What a hardware wallet may sign instead: Solana's off-chain message format, with its own prefix.
    ["the off-chain message format", (sign: (m: string) => string, message: string) => sign(`\xffsolana offchain\0${message}`)],
  ])("rejects %s as a signature", async (_, make) => {
    const browser = new Browser();
    const wallet = keypair();
    const { data } = await browser.call(nonce, { address: wallet.address });
    expect((await browser.call(verify, { nonce: data.nonce, address: wallet.address, signature: make(wallet.sign, data.message) })).status).toBe(401);
    expect(await sessionOf(browser)).toBeNull();
  });
  it("rejects malformed addresses", async () => {
    for (const address of ["", "0x1234", "l".repeat(44)]) expect((await new Browser().call(nonce, { address })).status).toBe(422);
  });
});

describe("changing accounts", () => {
  it("ends the previous account's session, even for a copy of its cookie", async () => {
    const browser = new Browser();
    const [a, b] = [keypair(), keypair()];
    await signIn(browser, a);
    const copy = browser.cookies.get("traza_session");
    const before = (await getSession(copy))!;
    await signIn(browser, b);
    expect(await getSession(copy)).toBeNull();
    const after = (await sessionOf(browser))!;
    expect(after.address).toBe(b.address);
    expect([after.userId, after.walletId]).not.toContain(before.userId);
    expect(after.walletId).not.toBe(before.walletId);
    const log = await db().select().from(schema.auditLogs).where(eq(schema.auditLogs.walletId, before.walletId));
    expect(log.map((l) => l.action)).toContain("auth.session_replaced");
  });
  it("keeps the current session when the new account's signature is refused", async () => {
    const { browser, wallet } = await signIn();
    const other = keypair();
    const { data } = await browser.call(nonce, { address: other.address });
    expect((await browser.call(verify, { nonce: data.nonce, address: other.address, signature: wallet.sign(data.message) })).status).toBe(401);
    expect(await sessionOf(browser)).toMatchObject({ address: wallet.address });
  });
  it("doesn't touch the same wallet's session in another browser", async () => {
    const wallet = keypair();
    const [one, two] = [await signIn(new Browser(), wallet), await signIn(new Browser(), wallet)];
    expect(await sessionOf(one.browser)).not.toBeNull();
    expect(await sessionOf(two.browser)).not.toBeNull();
  });
});

describe("a wallet that disconnects or shares another account", () => {
  const [mine, other] = [{ address: "mine" }, { address: "other" }];
  it.each([
    ["this account is still shared", [mine], true, false],
    ["this account is shared among others", [other, mine], true, false],
    ["another account is shared instead", [other], true, true],
    ["another account is shared from the start", [other], false, true],
    ["nothing is shared any more", [], true, true],
    ["nothing was shared yet, as when the wallet is locked", [], false, false],
  ])("when %s", (_, shared, seen, lost) => {
    expect(accountLost(shared, "mine", seen)).toBe(lost);
  });
});

describe("asking a wallet for its signature", () => {
  const account = { address: "a", chains: ["solana:mainnet"] } as unknown as WalletAccount;
  const wallet = (answer: (message: Uint8Array) => object | undefined) =>
    ({ name: "Test wallet", features: { "solana:signMessage": { signMessage: async ({ message }: { message: Uint8Array }) => [answer(message)].filter(Boolean) } } }) as unknown as SolanaWallet;
  const signature = new Uint8Array(64).fill(7);

  it("accepts a signature over exactly what was asked", async () => {
    expect(await signMessage(wallet((m) => ({ signedMessage: m.slice(), signature })), account, "hello")).toEqual(signature);
    // Some wallets leave signedMessage out. The server checks the signature either way.
    expect(await signMessage(wallet(() => ({ signature })), account, "hello")).toEqual(signature);
  });
  it("refuses a message the wallet changed, and says why", async () => {
    const prefixed = wallet((m) => ({ signedMessage: new Uint8Array([255, ...m]), signature }));
    await expect(signMessage(prefixed, account, "hello")).rejects.toThrow(UnsupportedWalletError);
    await expect(signMessage(prefixed, account, "hello")).rejects.toThrow(/Test wallet changed the message.*hardware wallets/);
    await expect(signMessage(wallet((m) => ({ signedMessage: m.map((b) => b ^ 1), signature })), account, "hello")).rejects.toThrow(UnsupportedWalletError);
    await expect(signMessage(wallet(() => undefined), account, "hello")).rejects.toThrow(/no signature/);
  });
  it("tells a refusal by the person from a failure", () => {
    for (const e of [{ code: 4001 }, new Error("User rejected the request."), new Error("Request denied")]) expect(isRejection(e)).toBe(true);
    for (const e of [new Error("Ledger device: UNKNOWN_ERROR"), undefined, null, "nope"]) expect(isRejection(e)).toBe(false);
  });
});

describe("sessions", () => {
  it("refuses protected routes without a session", async () => {
    expect((await new Browser().call(quote, { side: "sell", mint: "x", tokenAmount: "1" })).status).toBe(401);
    expect((await new Browser().call(tokens, undefined, { method: "GET" })).status).toBe(401);
  });
  it("ends on sign-out, for a copy of the cookie too", async () => {
    const { browser } = await signIn();
    const copy = browser.cookies.get("traza_session");
    await browser.call(logout);
    expect(browser.cookies.has("traza_session")).toBe(false);
    expect(await getSession(copy)).toBeNull();
  });
  it("expires a day after sign-in, however much it's used", async () => {
    const { browser } = await signIn();
    const token = browser.cookies.get("traza_session");
    const session = (await getSession(token))!;
    expect(session.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(SESSION_TTL_MS);
    expect(await getSession(token, new Date(session.expiresAt.getTime() - 1000))).toMatchObject({ expiresAt: session.expiresAt });
    expect(await getSession(token, session.expiresAt)).toBeNull();
    // The API answers the same way, and the cookie can't revive it.
    await db().update(schema.sessions).set({ expiresAt: new Date(Date.now() - 1) }).where(eq(schema.sessions.id, session.id));
    const { status, data } = await browser.call(tokens, undefined, { method: "GET" });
    expect([status, data.error.message]).toEqual([401, "Your session ended. Sign in again to continue."]);
  });
  it("stores only a hash of the token", async () => {
    const { browser } = await signIn();
    const token = browser.cookies.get("traza_session")!;
    expect(await db().select().from(schema.sessions).where(eq(schema.sessions.tokenHash, token))).toHaveLength(0);
  });
  it("refuses other origins and missing origins", async () => {
    const { browser } = await signIn();
    for (const origin of ["https://evil.example", null]) expect((await browser.call(logout, undefined, { origin })).status).toBe(403);
  });
  it("limits repeated requests", async () => {
    const limit = { name: `t-${Math.random()}`, max: 2, windowSeconds: 60 };
    await enforceLimit(limit, "a");
    await enforceLimit(limit, "a");
    await enforceLimit(limit, "b");
    await expect(enforceLimit(limit, "a")).rejects.toThrow(/Too many/);
  });
  it("tells visitors apart only by what a proxy it trusts says", async () => {
    const keys = async (trusted: string) => {
      vi.resetModules();
      vi.stubEnv("TRUST_PROXY", trusted);
      const { clientKey } = await import("@/server/http/rate-limit");
      return [undefined, "1.1.1.1", "2.2.2.2, 1.1.1.1"].map((from) => clientKey(new Request(ORIGIN, { headers: from ? { "x-forwarded-for": from } : {} })));
    };
    // The proxy adds the address it sees at the end. Anything before that was sent by the visitor.
    expect(await keys("true")).toEqual(["unknown", "1.1.1.1", "1.1.1.1"]);
    // Without a proxy, all of it was.
    expect(await keys("false")).toEqual(["shared", "shared", "shared"]);
    vi.unstubAllEnvs();
  });
});
