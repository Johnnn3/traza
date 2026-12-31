import { and, asc, eq, exists, gt, inArray, isNotNull, isNull, lt, lte, ne, notInArray, or, sql } from "drizzle-orm";
import type { BalanceReason } from "@/lib/labels";
import { raiseAlert } from "../alerts";
import { audit } from "../audit";
import { syncCard, syncFunding } from "../cards/service";
import { config } from "../config";
import { db, schema } from "../db";
import { AppError } from "../errors";
import { ELIGIBLE_SALE_EVIDENCE, isOpen, type Funding } from "../money-trail/engine";
import { FUNDING_OPEN } from "../money-trail/settle";
import { errorCode } from "../operations";
import { cardsProvider, isConnected } from "../providers";
import { TRADE_IN_FLIGHT } from "../trading/provider";
import { isTradePending, syncTrade } from "../trading/service";
import { reconcileWallet } from "../wallet/reconcile";

const { cardFundings, cards, jobHeartbeats, operationChecks, saleProceeds, sessions, trades, walletMonitors, wallets } = schema;

const JOB = "background-checks";
/** An unfinished operation is checked this many times, over about an hour, before a person has to look at it. */
export const MAX_ATTEMPTS = 12;
const FIRST_RETRY_MS = 5_000;
const MAX_RETRY_MS = 15 * 60_000;
/** Longer than a check can take. After that, another worker may pick the operation up. */
const LEASE_MS = 3 * 60_000;
const BATCH = 50;
const PARALLEL = 5;
const WALLET_EVERY_MS = 5 * 60_000;
const WALLET_BATCH = 20;
const CARD_EVERY_MS = 10 * 60_000;
const CARD_BATCH = 20;
const ALERT_AFTER_FAILURES = 3;
/** Monitoring reports the job as unhealthy when it hasn't succeeded for this long. */
const STALE_AFTER_MS = 15 * 60_000;

export const retryDelay = (attempts: number) => Math.min(FIRST_RETRY_MS * 2 ** (attempts - 1), MAX_RETRY_MS);

/**
 * The time until the next look at a payment that nobody has made yet. People
 * may take hours over it, so these looks don't count as attempts. Null once the
 * payment should have expired, and for every other funding.
 */
export function paymentPace(f: Pick<Funding, "status" | "initiatedAt" | "paymentExpiresAt">, now = Date.now()): number | null {
  if (f.status !== "awaiting_payment" || now > f.paymentExpiresAt!.getTime() + 60 * 60_000) return null;
  return now - f.initiatedAt.getTime() < 30 * 60_000 ? 60_000 : 10 * 60_000;
}

type Check = typeof operationChecks.$inferSelect;
const KINDS = [
  { kind: "trade", table: trades, pending: [...TRADE_IN_FLIGHT] },
  { kind: "card_funding", table: cardFundings, pending: [...FUNDING_OPEN] },
] as const;

/* ---------- unfinished trades and card fundings ---------- */

/** Puts every unfinished operation on the schedule and takes finished ones off, whoever finished them. */
async function updateSchedule() {
  for (const { kind, table, pending } of KINDS) {
    await db().execute(sql`
      insert into ${operationChecks} (kind, entity_id, wallet_id, environment, next_attempt_at)
      select ${kind}::operation_kind, o.id, o.wallet_id, o.environment, now()
      from ${table} o join ${wallets} w on w.id = o.wallet_id and w.retired_at is null
      where o.status in (${sql.join(pending.map((s) => sql`${s}`), sql`, `)})
      on conflict (kind, entity_id) do nothing`);
    await db()
      .update(operationChecks)
      .set({ status: "settled", leasedUntil: null, lastResult: sql`${table.status}::text`, updatedAt: new Date() })
      .from(table)
      .where(and(eq(operationChecks.kind, kind), eq(operationChecks.entityId, table.id), ne(operationChecks.status, "settled"), notInArray(table.status, [...pending] as never[])));
  }
  await db()
    .update(operationChecks)
    .set({ status: "settled", leasedUntil: null, lastResult: "workspace_reset", updatedAt: new Date() })
    .from(wallets)
    .where(and(eq(wallets.id, operationChecks.walletId), isNotNull(wallets.retiredAt), ne(operationChecks.status, "settled")));
}

/** Claims operations that are due. The lease and `skip locked` keep two workers off the same one. */
async function claimDue(): Promise<Check[]> {
  const now = new Date();
  return db().transaction(async (tx) => {
    const due = await tx
      .select({ id: operationChecks.id })
      .from(operationChecks)
      .where(
        and(
          eq(operationChecks.status, "scheduled"),
          inArray(operationChecks.environment, config().environments),
          lte(operationChecks.nextAttemptAt, now),
          or(isNull(operationChecks.leasedUntil), lt(operationChecks.leasedUntil, now)),
        ),
      )
      .orderBy(asc(operationChecks.nextAttemptAt))
      .limit(BATCH)
      .for("update", { skipLocked: true });
    if (!due.length) return [];
    return tx
      .update(operationChecks)
      .set({ leasedUntil: new Date(now.getTime() + LEASE_MS), attempts: sql`${operationChecks.attempts} + 1`, lastAttemptAt: now, updatedAt: now })
      .where(inArray(operationChecks.id, due.map((d) => d.id)))
      .returning();
  });
}

type Outcome = "settled" | "retry" | "needs_review";

/**
 * Asks the provider about one operation. The services do the actual work, so
 * the rules are the same ones a browser goes through: settling twice changes
 * nothing, and an unknown outcome never releases a reservation.
 */
async function checkOperation(check: Check): Promise<Outcome> {
  const scope = { walletId: check.walletId, environment: check.environment };
  let lastResult: string;
  let pending = true;
  let pace: number | null = null;
  try {
    if (check.kind === "trade") {
      const trade = await syncTrade(scope, check.entityId);
      [lastResult, pending] = [trade.status, isTradePending(trade)];
    } else {
      const funding = await syncFunding(scope, check.entityId);
      [lastResult, pending, pace] = [funding.status, isOpen(funding), paymentPace(funding)];
    }
  } catch (error) {
    lastResult = `error: ${errorCode(error)}`;
  }

  const outcome: Outcome = !pending ? "settled" : pace === null && check.attempts >= MAX_ATTEMPTS ? "needs_review" : "retry";
  const now = new Date();
  const entity = { entityType: check.kind, entityId: check.entityId };
  await db().transaction(async (tx) => {
    await tx
      .update(operationChecks)
      .set({
        status: outcome === "retry" ? "scheduled" : outcome,
        ...(pace === null ? {} : { attempts: 0 }),
        nextAttemptAt: new Date(now.getTime() + (pace ?? retryDelay(check.attempts))),
        leasedUntil: null,
        lastResult,
        updatedAt: now,
      })
      // If the lease ran out and someone else took over, their result counts.
      .where(and(eq(operationChecks.id, check.id), eq(operationChecks.lastAttemptAt, check.lastAttemptAt!)));
    if (outcome === "needs_review") await audit(tx, { action: "operation.needs_review", ...scope, ...entity, detail: { attempts: check.attempts, lastResult } });
  });
  if (outcome === "needs_review") {
    await raiseAlert({
      kind: "operation_needs_review",
      summary: `a ${check.kind === "trade" ? "trade" : "card funding"} still has no outcome after ${check.attempts} checks`,
      environment: check.environment,
      ...entity,
      detail: { attempts: check.attempts, lastResult },
    });
  }
  return outcome;
}

/** Puts operations that need review back on the schedule, with a fresh set of attempts. */
export async function requeueOperations(entityId?: string): Promise<number> {
  const rows = await db()
    .update(operationChecks)
    .set({ status: "scheduled", attempts: 0, nextAttemptAt: new Date(), leasedUntil: null, updatedAt: new Date() })
    .where(and(eq(operationChecks.status, "needs_review"), entityId ? eq(operationChecks.entityId, entityId) : undefined))
    .returning();
  for (const r of rows) await audit(db(), { action: "operation.requeued", walletId: r.walletId, environment: r.environment, entityType: r.kind, entityId: r.entityId });
  return rows.length;
}

/** Someone is still signed in to this wallet. */
const inUse = (walletId: typeof wallets.id | typeof cards.walletId) =>
  exists(db().select({ id: sessions.id }).from(sessions).where(and(eq(sessions.walletId, walletId), isNull(sessions.revokedAt), gt(sessions.expiresAt, new Date()))));

/* ---------- wallet balances ---------- */

/** Failures of the connection itself. Every other wallet would run into the same one. */
const CONNECTION_FAILURES: readonly (BalanceReason | null)[] = ["not_configured", "wrong_network", "unreachable", "timeout", "rate_limited"];

/** Looks again at wallets that still have unused sale proceeds, so money that left is noticed without anyone asking. */
async function checkWallets() {
  const now = new Date();
  const due = await db()
    .select({ walletId: wallets.id, environment: wallets.environment })
    .from(wallets)
    .leftJoin(walletMonitors, eq(walletMonitors.walletId, wallets.id))
    .where(
      and(
        isNull(wallets.retiredAt),
        inArray(wallets.environment, config().environments),
        or(isNull(walletMonitors.checkedAt), lt(walletMonitors.checkedAt, new Date(now.getTime() - WALLET_EVERY_MS))),
        exists(
          db()
            .select({ id: saleProceeds.id })
            .from(saleProceeds)
            .where(and(eq(saleProceeds.walletId, wallets.id), gt(saleProceeds.availableMicro, 0n), inArray(saleProceeds.evidence, Object.values(ELIGIBLE_SALE_EVIDENCE)))),
        ),
        // Abandoned demo workspaces would otherwise be checked for ever.
        or(ne(wallets.environment, "demo"), inUse(wallets.id)),
      ),
    )
    .orderBy(sql`${walletMonitors.checkedAt} asc nulls first`)
    .limit(WALLET_BATCH);

  let checked = 0;
  let notReconciled = 0;
  for (const scope of due) {
    try {
      const { status, reason } = await reconcileWallet(scope, "background");
      checked += 1;
      if (status !== "reconciled") notReconciled += 1;
      if (status === "unavailable" && CONNECTION_FAILURES.includes(reason)) break;
    } catch (error) {
      // Such as a wallet whose records kept changing. The next run tries again.
      notReconciled += 1;
      console.error(`Background wallet check failed: ${errorCode(error)}`);
    }
  }
  return { checked, notReconciled };
}

/* ---------- cards ---------- */

/**
 * Looks at the cards of people who are signed in, where the provider has to be
 * asked, so their purchases turn up even if it never announces them.
 */
async function checkCards() {
  const environments = config().environments.filter((e) => isConnected(e).cards && cardsProvider(e).listTransactions);
  let checked = 0;
  let failed = 0;
  while (environments.length && checked + failed < CARD_BATCH) {
    const now = new Date();
    const due = db()
      .select({ id: cards.id })
      .from(cards)
      .where(
        and(
          inArray(cards.environment, environments),
          inArray(cards.status, ["activating", "active", "frozen"]),
          or(isNull(cards.checkedAt), lt(cards.checkedAt, new Date(now.getTime() - CARD_EVERY_MS))),
          inUse(cards.walletId),
        ),
      )
      .orderBy(sql`${cards.checkedAt} asc nulls first`)
      .limit(1)
      .for("update", { skipLocked: true });
    // Marked before asking, so another worker leaves it alone and one bad card can't hold up the others.
    const [card] = await db().update(cards).set({ checkedAt: now }).where(inArray(cards.id, due)).returning({ walletId: cards.walletId, environment: cards.environment });
    if (!card) break;
    try {
      await syncCard(card);
      checked += 1;
    } catch (error) {
      failed += 1;
      console.error(`Background card check failed: ${errorCode(error)}`);
      // The provider itself is the problem, so the next card would run into it too.
      if (error instanceof AppError && error.code === "provider_unavailable") break;
    }
  }
  return { checked, failed };
}

/* ---------- one run ---------- */

export type JobReport = { operations: Record<Outcome, number>; wallets: { checked: number; notReconciled: number }; cards: { checked: number; failed: number } };

const beat = (values: Partial<typeof jobHeartbeats.$inferInsert> & { startedAt: Date }, onRepeat: object = values) =>
  db().insert(jobHeartbeats).values({ job: JOB, ...values }).onConflictDoUpdate({ target: jobHeartbeats.job, set: onRepeat });

/** Counted here as well as in the database, since the database may be what is failing. */
let failuresInARow = 0;

/**
 * Does everything that is due, then returns. Run it from `npm run worker` or
 * have a scheduler call the jobs endpoint. Overlapping runs are safe.
 */
export async function runBackgroundChecks(): Promise<JobReport> {
  const startedAt = new Date();
  try {
    await beat({ startedAt });
    await updateSchedule();
    const due = await claimDue();
    const operations: JobReport["operations"] = { settled: 0, retry: 0, needs_review: 0 };
    for (let i = 0; i < due.length; i += PARALLEL) {
      for (const outcome of await Promise.all(due.slice(i, i + PARALLEL).map(checkOperation))) operations[outcome] += 1;
    }
    const report: JobReport = { operations, wallets: await checkWallets(), cards: await checkCards() };
    const finishedAt = new Date();
    await beat({ startedAt, finishedAt, lastSuccessAt: finishedAt, failures: 0, lastError: null, result: report });
    failuresInARow = 0;
    return report;
  } catch (error) {
    failuresInARow += 1;
    const failed = { startedAt, finishedAt: new Date(), lastError: errorCode(error) };
    const [stored] = await beat({ ...failed, failures: 1 }, { ...failed, failures: sql`${jobHeartbeats.failures} + 1` })
      .returning({ failures: jobHeartbeats.failures })
      .catch(() => []);
    // A scheduler may start a new process for every run, and then only the stored count grows.
    const failures = Math.max(failuresInARow, stored?.failures ?? 0);
    if (failures === ALERT_AFTER_FAILURES) {
      await raiseAlert({ kind: "job_failing", summary: `background checks failed ${failures} times in a row`, detail: { lastError: failed.lastError } });
    }
    throw error;
  }
}

/** For uptime monitoring and the settings page. */
export async function getJobHealth() {
  const tally = (where: ReturnType<typeof sql>) => sql<number>`count(*) filter (where ${where})`.mapWith(Number);
  const [[heartbeat], [operations], [monitors]] = await Promise.all([
    db().select().from(jobHeartbeats).where(eq(jobHeartbeats.job, JOB)),
    db()
      .select({
        scheduled: tally(sql`${operationChecks.status} = 'scheduled'`),
        overdue: tally(sql`${operationChecks.status} = 'scheduled' and ${operationChecks.nextAttemptAt} < now() - interval '15 minutes'`),
        needsReview: tally(sql`${operationChecks.status} = 'needs_review'`),
      })
      .from(operationChecks),
    db().select({ notReconciled: tally(sql`${walletMonitors.status} <> 'reconciled'`) }).from(walletMonitors),
  ]);
  const lastSuccessAt = heartbeat?.lastSuccessAt ?? null;
  return {
    healthy: !!lastSuccessAt && Date.now() - lastSuccessAt.getTime() < STALE_AFTER_MS && heartbeat!.failures < ALERT_AFTER_FAILURES,
    lastSuccessAt,
    failures: heartbeat?.failures ?? 0,
    lastError: heartbeat?.lastError ?? null,
    operations: operations!,
    wallets: monitors!,
  };
}

/** For `npm run worker -- --requeue`, which takes an id or "all". */
export async function requeueByName(target: string) {
  if (target !== "all" && !/^[0-9a-f-]{36}$/i.test(target)) throw new AppError("bad_request", 'Give the id of a trade or card funding, or "all".');
  return requeueOperations(target === "all" ? undefined : target);
}
