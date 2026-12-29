import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { POST as startDemo } from "@/app/api/auth/demo/route";
import { POST as logout } from "@/app/api/auth/logout/route";
import { POST as nonce } from "@/app/api/auth/nonce/route";
import { POST as verify } from "@/app/api/auth/verify/route";
import { POST as setEnvironment } from "@/app/api/session/environment/route";
import { GET as tokens } from "@/app/api/tokens/route";
import { POST as quote } from "@/app/api/trades/route";
import { createSignInChallenge, getSession, NONCE_TTL_MS, SESSION_TTL_MS, verifySignIn } from "@/server/auth/service";
import { closeDb, db, schema } from "@/server/db";
import { enforceLimit } from "@/server/http/rate-limit";
import { Browser, keypair } from "./helpers/http";

afterAll(closeDb);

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
  it("rejects malformed addresses", async () => {
    for (const address of ["", "0x1234", "l".repeat(44)]) expect((await new Browser().call(nonce, { address })).status).toBe(422);
  });
});

describe("sessions", () => {
  it("refuses protected routes without a session", async () => {
    expect((await new Browser().call(quote, { side: "sell", mint: "x", tokenAmount: "1" })).status).toBe(401);
    expect((await new Browser().call(tokens, undefined, { method: "GET" })).status).toBe(401);
  });
  it("ends on sign-out and on expiry", async () => {
    const { browser } = await signIn();
    const token = browser.cookies.get("traza_session");
    expect(await getSession(token, new Date(Date.now() + SESSION_TTL_MS + 1000))).toBeNull();
    await browser.call(logout);
    expect(await getSession(token)).toBeNull();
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
});

describe("environments", () => {
  it("keeps a demo visitor out of live", async () => {
    const browser = new Browser();
    await browser.call(startDemo, { withHistory: false });
    expect((await browser.call(setEnvironment, { environment: "live" })).status).toBe(403);
    expect((await browser.call(setEnvironment, { environment: "sandbox" })).status).toBe(403);
  });
  it("gives a signed-in wallet a separate demo workspace, and never runs demo trades in live", async () => {
    const { browser, wallet } = await signIn();
    const order = { side: "sell", mint: "demo-mint-sol", tokenAmount: "1000000" };
    expect((await browser.call(quote, order)).status).toBe(503);
    await browser.call(setEnvironment, { environment: "demo" });
    const demo = await getSession(browser.cookies.get("traza_session"));
    expect(demo!.address).toMatch(/^Demo/);
    expect((await browser.call(quote, order)).status).toBe(200);
    await browser.call(setEnvironment, { environment: "live" });
    expect((await getSession(browser.cookies.get("traza_session")))!.address).toBe(wallet.address);
  });
});
