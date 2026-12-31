import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getSession, startDemoSession, type Session } from "@/server/auth/service";
import { startFunding, syncFunding } from "@/server/cards/service";
import { db, schema } from "@/server/db";
import { DemoCardsProvider } from "@/server/demo/cards-provider";
import { DemoTradingProvider } from "@/server/demo/trading-provider";
import { loadSampleHistory } from "@/server/demo/simulate";
import { submitOnce } from "@/server/demo/operations";
import { debit } from "@/server/demo/holdings";
import { resetDemo } from "@/server/demo/workspace";
import { getJobHealth, MAX_ATTEMPTS, requeueByName, retryDelay, runBackgroundChecks } from "@/server/jobs/background";
import { reconcile, scopeOf } from "@/server/money-trail/ledger";
import { getSummary } from "@/server/money-trail/queries";
import { confirmTrade, quoteTrade } from "@/server/trading/service";
import { makeTrade, makeWallet, t, usd } from "./helpers/factory";
import { ownDatabase } from "./helpers/own-database";

const SECRET = "test-secret-".repeat(4);
const { auditLogs, cardFundings, cards, demoOperations, jobHeartbeats, operationChecks, trades } = schema;

let drop: () => Promise<void>;
let hook: Server;
let answer = 200;
let alerts: Record<string, unknown>[] = [];
let log: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  hook = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      alerts.push(JSON.parse(body));
      res.writeHead(answer).end();
    });
  });
  await new Promise<void>((resolve) => hook.listen(0, "127.0.0.1", resolve));
  process.env.ALERT_WEBHOOK_URL = `http://127.0.0.1:${(hook.address() as AddressInfo).port}/`;
  process.env.JOB_SECRET = SECRET;
  drop = await ownDatabase();
});
afterAll(async () => {
  hook.close();
  await drop();
});
beforeEach(() => {
  alerts = [];
  answer = 200;
  log = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  // Leave nothing unfinished for the next test's run to pick up.
  await db().update(operationChecks).set({ status: "settled" });
  await db().update(cardFundings).set({ status: "cancelled" }).where(sql`status in ('awaiting_payment', 'reserved', 'processing', 'unknown')`);
  await db().update(trades).set({ status: "cancelled" }).where(sql`status in ('signed', 'submitted', 'confirmed')`);
});

const workspace = async (withHistory = true): Promise<Session> => {
  const session = (await getSession((await startDemoSession()).token))!;
  if (withHistory) await loadSampleHistory(session);
  return session;
};
const fund = (s: Session, simulate = "success") => startFunding(s, { amountMicro: usd(10), expectedFeeMicro: 600_000n, idempotencyKey: randomUUID(), simulate });
/** Lets the demo provider reach its answer without waiting for it. */
const later = (s: Session) => db().update(demoOperations).set({ submittedAt: new Date(Date.now() - 60_000) }).where(eq(demoOperations.walletId, s.walletId));
const makeDue = (id: string) => db().update(operationChecks).set({ nextAttemptAt: new Date(Date.now() - 1) }).where(eq(operationChecks.entityId, id));
const check = async (id: string) => (await db().select().from(operationChecks).where(eq(operationChecks.entityId, id)))[0];
const funding = async (id: string) => (await db().select().from(cardFundings).where(eq(cardFundings.id, id)))[0]!;
const actions = async (id: string) => (await db().select().from(auditLogs).where(eq(auditLogs.entityId, id))).map((a) => a.action);

describe("unfinished operations", () => {
  it("are settled without a browser", async () => {
    const s = await workspace(false);
    const quote = await quoteTrade(s, { side: "sell", mint: "demo-mint-sol", tokenAmount: 1_000_000_000n });
    await confirmTrade(s, quote.id, {});
    await later(s);
    expect((await runBackgroundChecks()).operations).toEqual({ settled: 1, retry: 0, needs_review: 0 });
    expect((await db().select().from(trades).where(eq(trades.id, quote.id)))[0]).toMatchObject({ status: "finalized", evidence: "sample" });

    const f = await fund(s);
    await later(s);
    await runBackgroundChecks();
    expect(await funding(f.id)).toMatchObject({ status: "confirmed", creditedMicro: usd(10) });
    expect(await check(f.id)).toMatchObject({ status: "settled", lastResult: "confirmed", attempts: 1, leasedUntil: null });
    expect(await actions(f.id)).toEqual(expect.arrayContaining(["funding.started", "funding.confirmed"]));
    expect((await db().select().from(cards).where(eq(cards.walletId, s.walletId)))[0]!.balanceMicro).toBe(usd(10));
    expect(await reconcile(scopeOf(s))).toEqual([]);
  });
  it("are handled once by overlapping runs", async () => {
    const s = await workspace();
    const f = await fund(s);
    await later(s);
    const asked = vi.spyOn(DemoCardsProvider.prototype, "getFundingStatus");
    const before = (await getSummary(scopeOf(s))).card.held;
    const reports = await Promise.all([runBackgroundChecks(), runBackgroundChecks(), runBackgroundChecks()]);
    expect(reports.map((r) => r.operations.settled).sort()).toEqual([0, 0, 1]);
    expect(asked).toHaveBeenCalledTimes(1);
    expect((await getSummary(scopeOf(s))).card.held).toBe(before + usd(10));
    expect((await actions(f.id)).filter((a) => a === "funding.confirmed")).toHaveLength(1);
  });
  it("keep their reservation while the outcome is unknown", async () => {
    const s = await workspace();
    const f = await fund(s, "uncertain");
    expect(f.status).toBe("unknown");
    await runBackgroundChecks();
    const first = (await check(f.id))!;
    expect(first).toMatchObject({ status: "scheduled", attempts: 1, lastResult: "unknown" });
    expect(first.nextAttemptAt.getTime() - first.updatedAt.getTime()).toBe(retryDelay(1));
    expect((await getSummary(scopeOf(s))).sales.reserved).toBe(10_600_000n);
    // Not due yet, so a second run leaves it alone.
    expect((await runBackgroundChecks()).operations).toEqual({ settled: 0, retry: 0, needs_review: 0 });

    await later(s);
    await makeDue(f.id);
    await runBackgroundChecks();
    expect((await funding(f.id)).status).toBe("confirmed");
    expect((await getSummary(scopeOf(s))).sales.reserved).toBe(0n);
  });
  it("wait longer after every attempt, up to a limit", () => {
    expect([1, 2, 3, 4].map(retryDelay)).toEqual([5_000, 10_000, 20_000, 40_000]);
    expect(retryDelay(MAX_ATTEMPTS)).toBe(15 * 60_000);
  });
  it("go to a person after the last attempt, without releasing anything, and can be put back", async () => {
    const s = await workspace();
    const f = await fund(s);
    const down = vi.spyOn(DemoCardsProvider.prototype, "getFundingStatus").mockRejectedValue(new TypeError("secret detail"));
    await runBackgroundChecks();
    expect(await check(f.id)).toMatchObject({ status: "scheduled", attempts: 1, lastResult: "error: TypeError" });
    await db().update(operationChecks).set({ attempts: MAX_ATTEMPTS - 1 }).where(eq(operationChecks.entityId, f.id));
    await makeDue(f.id);
    expect((await runBackgroundChecks()).operations.needs_review).toBe(1);
    expect(await check(f.id)).toMatchObject({ status: "needs_review", attempts: MAX_ATTEMPTS });
    expect((await funding(f.id)).status).toBe("processing");
    expect((await getSummary(scopeOf(s))).sales.reserved).toBe(10_600_000n);
    expect(await actions(f.id)).toContain("operation.needs_review");
    expect(alerts).toMatchObject([{ kind: "operation_needs_review", environment: "demo", entityType: "card_funding", entityId: f.id, detail: { attempts: MAX_ATTEMPTS, lastResult: "error: TypeError" } }]);
    expect(JSON.stringify(alerts) + JSON.stringify(log.mock.calls)).not.toMatch(/secret detail|10600000/);
    expect((await getJobHealth()).operations.needsReview).toBe(1);

    // Nothing asks again until someone decides to.
    await makeDue(f.id);
    const calls = down.mock.calls.length;
    await runBackgroundChecks();
    expect(down.mock.calls).toHaveLength(calls);
    down.mockRestore();
    await later(s);
    await expect(requeueByName("everything")).rejects.toThrow(/Give the id/);
    expect([await requeueByName(f.id), await requeueByName(f.id)]).toEqual([1, 0]);
    await runBackgroundChecks();
    expect((await funding(f.id)).status).toBe("confirmed");
    expect(await actions(f.id)).toContain("operation.requeued");
  });
  it("become unresolved, with one alert, when the provider has the money but didn't credit the card", async () => {
    const s = await workspace();
    const scope = scopeOf(s);
    const before = (await getSummary(scope)).sales;
    const f = await fund(s);
    const says = vi.spyOn(DemoCardsProvider.prototype, "getFundingStatus").mockResolvedValue({ state: "unresolved", reason: "The card wasn't credited.", receivedMicro: 10_600_000n });
    expect((await runBackgroundChecks()).operations.settled).toBe(1);
    expect(await check(f.id)).toMatchObject({ status: "settled", lastResult: "unresolved" });
    expect(await actions(f.id)).toContain("funding.unresolved");
    expect((await getSummary(scope)).sales).toEqual({ ...before, unused: before.unused - 10_600_000n, unresolved: 10_600_000n });
    expect(alerts).toMatchObject([{ kind: "funding_unresolved", environment: "demo", entityType: "card_funding", entityId: f.id }]);
    expect(JSON.stringify(alerts)).not.toContain("10600000");
    await runBackgroundChecks();
    expect(alerts).toHaveLength(1);

    // A failure reported afterwards doesn't free the money. Crediting the card does move it there.
    says.mockResolvedValue({ state: "failed", reason: "Declined" });
    expect((await syncFunding(scope, f.id)).status).toBe("unresolved");
    says.mockResolvedValue({ state: "confirmed", at: new Date(), creditedMicro: usd(10), feeMicro: 600_000n });
    expect((await syncFunding(scope, f.id)).status).toBe("confirmed");
    expect((await getSummary(scope)).sales).toEqual({ ...before, unused: before.unused - 10_600_000n, allocated: before.allocated + usd(10), fees: before.fees + 600_000n });
    expect(await reconcile(scope)).toEqual([]);
  });
  it("are left to the worker that claimed them, until its claim runs out", async () => {
    const s = await workspace();
    const f = await fund(s);
    await runBackgroundChecks();
    await later(s);
    await makeDue(f.id);
    const lease = (ms: number) => db().update(operationChecks).set({ leasedUntil: new Date(Date.now() + ms) }).where(eq(operationChecks.entityId, f.id));
    await lease(60_000);
    await runBackgroundChecks();
    expect((await funding(f.id)).status).toBe("processing");
    await lease(-1);
    await runBackgroundChecks();
    expect((await funding(f.id)).status).toBe("confirmed");
  });
  it("still check the wallet when the card balance can't be read afterwards", async () => {
    const s = await workspace();
    const f = await fund(s);
    await later(s);
    vi.spyOn(DemoCardsProvider.prototype, "getCard").mockRejectedValue(new Error("down"));
    expect((await runBackgroundChecks()).operations.settled).toBe(1);
    const outflows = await db().select().from(schema.walletOutflows).where(eq(schema.walletOutflows.fundingId, f.id));
    expect(outflows).toMatchObject([{ kind: "card_funding", amountMicro: 10_600_000n, fromProceedsMicro: 0n }]);
  });
  it("aren't touched in an environment that is switched off, or in a workspace that was reset", async () => {
    const live = await makeWallet("live");
    const trade = await makeTrade(live, usd(5), t(0), { status: "submitted", evidence: "pending", actualUsdcMicro: null, finalizedAt: null });
    const s = await workspace();
    const f = await fund(s);
    await runBackgroundChecks();
    await resetDemo(s);
    const asked = [vi.spyOn(DemoCardsProvider.prototype, "getFundingStatus"), vi.spyOn(DemoTradingProvider.prototype, "getStatus")];
    await makeDue(f.id);
    await runBackgroundChecks();
    for (const spy of asked) expect(spy).not.toHaveBeenCalled();
    expect(await check(f.id)).toMatchObject({ status: "settled", lastResult: "workspace_reset" });
    expect(await check(trade.id)).toMatchObject({ status: "scheduled", attempts: 0 });
  });
});

describe("wallet balances", () => {
  it("are checked without a browser, so money that left is noticed", async () => {
    const s = await workspace();
    const { unused } = (await getSummary(scopeOf(s))).sales;
    await submitOnce({ ref: randomUUID(), walletId: s.walletId, idempotencyKey: `transfer:${randomUUID()}`, payload: { usdc: `${usd(5)}` }, outcome: "success" }, async (tx) => {
      expect(await debit(tx, s.walletId, "USDC", usd(5))).toBe(true);
    });
    // Checked moments ago when the history was loaded, so it isn't due.
    await runBackgroundChecks();
    expect((await getSummary(scopeOf(s))).sales.unused).toBe(unused);
    await db().update(schema.walletMonitors).set({ checkedAt: new Date(Date.now() - 6 * 60_000) }).where(eq(schema.walletMonitors.walletId, s.walletId));
    expect((await runBackgroundChecks()).wallets).toEqual({ checked: 1, notReconciled: 0 });
    expect((await getSummary(scopeOf(s))).sales).toMatchObject({ unused: unused - usd(5), withdrawn: usd(5) });
    const [entry] = await db().select().from(schema.walletBalanceChecks).where(and(eq(schema.walletBalanceChecks.walletId, s.walletId), eq(schema.walletBalanceChecks.trigger, "background")));
    expect(entry).toMatchObject({ status: "reconciled", withdrawnMicro: usd(5) });
  });
});

describe("monitoring", () => {
  const breakIt = () => db().execute(sql`alter table operation_checks rename to operation_checks_gone`);
  const repair = () => db().execute(sql`alter table operation_checks_gone rename to operation_checks`);

  it("reports trouble once after three failed runs, even if each run is a new process", async () => {
    await runBackgroundChecks();
    expect(await getJobHealth()).toMatchObject({ healthy: true, failures: 0, lastError: null });
    await breakIt();
    try {
      for (let i = 1; i <= 4; i++) {
        vi.resetModules();
        const fresh = await import("@/server/jobs/background");
        await expect(fresh.runBackgroundChecks()).rejects.toThrow();
        expect(alerts).toHaveLength(i < 3 ? 0 : 1);
      }
    } finally {
      await repair();
    }
    expect(alerts[0]).toMatchObject({ kind: "job_failing", summary: "background checks failed 3 times in a row" });
    expect(await getJobHealth()).toMatchObject({ healthy: false, failures: 4 });
    await runBackgroundChecks();
    expect(await getJobHealth()).toMatchObject({ healthy: true, failures: 0, lastError: null });
  });
  it("counts as unhealthy when it hasn't run for a while", async () => {
    await runBackgroundChecks();
    await db().update(jobHeartbeats).set({ lastSuccessAt: new Date(Date.now() - 16 * 60_000) });
    expect((await getJobHealth()).healthy).toBe(false);
  });
  it("isn't affected by an alert that can't be delivered", async () => {
    answer = 500;
    const { raiseAlert } = await import("@/server/alerts");
    await expect(raiseAlert({ kind: "job_failing", summary: "x" })).resolves.toBeUndefined();
    expect(log.mock.calls.map((c: unknown[]) => c[0])).toContain("Alert webhook answered 500");
  });
});

describe("the endpoint for schedulers", () => {
  const call = async (method: "GET" | "POST", authorization?: string) => {
    const handlers = await import("@/app/api/jobs/reconcile/route");
    return handlers[method](new Request("http://localhost:3000/api/jobs/reconcile", { method, headers: authorization ? { authorization } : {} }));
  };
  it("needs the secret", async () => {
    for (const value of [undefined, "", "Bearer ", `Bearer ${SECRET}x`, SECRET]) {
      for (const method of ["GET", "POST"] as const) expect((await call(method, value)).status).toBe(401);
    }
  });
  it("runs the checks and reports health", async () => {
    await db().delete(jobHeartbeats);
    expect((await call("GET", `Bearer ${SECRET}`)).status).toBe(503);
    const run = await call("POST", `Bearer ${SECRET}`);
    expect(run.status).toBe(200);
    expect(await run.json()).toMatchObject({ operations: { settled: 0 }, wallets: { notReconciled: 0 } });
    const health = await call("GET", `Bearer ${SECRET}`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ healthy: true });
  });
  it("doesn't exist without a secret, and a short one is refused", async () => {
    try {
      delete process.env.JOB_SECRET;
      vi.resetModules();
      expect((await call("POST", "Bearer ")).status).toBe(404);
      process.env.JOB_SECRET = "short";
      vi.resetModules();
      await expect(import("@/server/config").then((m) => m.config())).rejects.toThrow(/JOB_SECRET/);
    } finally {
      process.env.JOB_SECRET = SECRET;
      vi.resetModules();
    }
  });
});
