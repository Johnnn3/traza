import { and, asc, eq, gt, inArray, isNull, lte, notInArray, or, sql } from "drizzle-orm";
import type { BalanceCheckStatus } from "@/lib/evidence";
import type { BalanceReason } from "@/lib/labels";
import { minBig, sumBig } from "@/lib/money";
import { raiseAlert } from "../alerts";
import { audit } from "../audit";
import { db, schema, type Executor, type Tx } from "../db";
import { AppError, notFound } from "../errors";
import { eligibleSales, withdrawProceeds } from "../money-trail/engine";
import { withWalletLock, type Scope } from "../money-trail/ledger";
import { FUNDING_OPEN } from "../money-trail/settle";
import { balanceSource } from "../providers";
import { TRADE_IN_FLIGHT } from "../trading/provider";
import type { Outflow, WalletReading } from "./source";

const { cardFundings, ledgerEntries, trades, walletBalanceChecks, walletMonitors, walletOutflows, wallets } = schema;

export type CheckTrigger = "card_funding" | "funding_review" | "trade_settled" | "funding_settled" | "wallet_transfer" | "sample_history" | "background" | "requested";

/** What a card funding may rely on. Anything but "reconciled" means nothing can be attributed to sales. */
export type BalanceBasis = {
  status: BalanceCheckStatus;
  reason: BalanceReason | null;
  /** What the wallet held, or null when it couldn't be read. */
  balanceMicro: bigint | null;
  asOf: Date | null;
  /** Unused proceeds of verified sales, after this check. */
  unusedMicro: bigint;
  /** The most that can honestly be attributed to those sales right now. */
  attributableMicro: bigint;
  checkId: string | null;
  /** Checks in a row that couldn't be finished, this one included. */
  failures: number;
};

const MAX_ATTEMPTS = 3;
/** One alert is raised when a wallet reaches this many unfinished checks in a row. */
export const ALERT_AFTER_FAILURES = 6;
/** A reading that waited longer than this for the wallet's lock is thrown away and repeated. */
const MAX_READING_AGE_MS = 60_000;
/** Allowance for the provider's, Solana's and our own clocks disagreeing. */
const CLOCK_SKEW_MS = 2 * 60_000;
/** How long a confirmed movement may take to show up in the wallet, in either direction. */
const IN_TRANSIT_MS = 24 * 60 * 60_000;

/**
 * Checks the wallet's real USDC balance against its recorded proceeds, records
 * what the check found, and runs `fn` in the same transaction. This is the only
 * way to get a figure that a card funding can be attributed against.
 *
 * The balance is read without holding the wallet's lock, since that involves a
 * network. If the ledger moved in the meantime the reading no longer describes
 * it, so it's discarded and taken again.
 */
export async function withReconciledWallet<T>(scope: Scope, trigger: CheckTrigger, fn: (tx: Tx, basis: BalanceBasis) => Promise<T>): Promise<T> {
  const [wallet] = await db().select({ address: wallets.address }).from(wallets).where(and(eq(wallets.id, scope.walletId), eq(wallets.environment, scope.environment)));
  if (!wallet) throw notFound("wallet");
  const source = balanceSource(scope.environment);
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const startedAt = Date.now();
    const version = await ledgerVersion(db(), scope);
    const [monitor] = await db().select({ cursor: walletMonitors.cursor }).from(walletMonitors).where(eq(walletMonitors.walletId, scope.walletId));
    const reading: WalletReading = source
      ? await source.read({ walletId: scope.walletId, address: wallet.address, cursor: monitor?.cursor ?? null })
      : { status: "unavailable", reason: "no_source" };
    const done = await withWalletLock(scope, async (tx) => {
      if ((await ledgerVersion(tx, scope)) !== version || Date.now() - startedAt > MAX_READING_AGE_MS) return null;
      const basis = await applyReading(tx, scope, reading, { trigger, source: source?.id ?? "none" });
      return { basis, value: await fn(tx, basis) };
    });
    if (!done) continue;
    // An environment without a balance source has nothing to repair.
    if (source && done.basis.failures === ALERT_AFTER_FAILURES) {
      await raiseAlert({
        kind: "wallet_not_reconciled",
        summary: `a wallet's balance couldn't be reconciled ${done.basis.failures} times in a row`,
        environment: scope.environment,
        entityType: "wallet",
        entityId: scope.walletId,
        detail: { status: done.basis.status, reason: done.basis.reason },
      });
    }
    return done.value;
  }
  throw new AppError("conflict", "Your records kept changing while we checked your wallet balance. Try again in a moment.");
}

export const reconcileWallet = (scope: Scope, trigger: CheckTrigger) => withReconciledWallet(scope, trigger, async (_, basis) => basis);

/** For checks that follow another operation. That operation already succeeded, so a failed check mustn't undo it. */
export async function tryReconcile(scope: Scope, trigger: CheckTrigger) {
  try {
    return await reconcileWallet(scope, trigger);
  } catch (error) {
    console.error(`Wallet check after ${trigger} failed: ${(error as Error).name}`);
    return null;
  }
}

/** Changes whenever proceeds are added, reserved, spent or returned. */
async function ledgerVersion(executor: Executor, scope: Scope) {
  const [row] = await executor.select({ seq: sql<string>`coalesce(max(${ledgerEntries.seq}), 0)::text` }).from(ledgerEntries).where(eq(ledgerEntries.walletId, scope.walletId));
  return row!.seq;
}

/* ---------- applying a reading ---------- */

type Lot = { id: string; soldAt: Date; left: bigint };
type Take = { saleProceedsId: string; amountMicro: bigint };

/** Takes from the oldest lots sold by `at`, changing `lots` to match. */
function takeOldest(lots: Lot[], amount: bigint, at: Date): Take[] {
  const takes: Take[] = [];
  let left = amount;
  for (const lot of lots) {
    if (left === 0n || lot.soldAt > at) break;
    const amountMicro = minBig(left, lot.left);
    if (amountMicro === 0n) continue;
    lot.left -= amountMicro;
    left -= amountMicro;
    takes.push({ saleProceedsId: lot.id, amountMicro });
  }
  return takes;
}

/** Something TRAZA started that takes USDC out of the wallet. */
type Spending = {
  kind: "card_funding" | "trade";
  id: string;
  amountMicro: bigint;
  startedAt: Date;
  endedAt: Date | null;
  state: "in_flight" | "done" | "failed";
  refs: (string | null)[];
  /** Its transaction is known, so no other transaction can be it. */
  exact: boolean;
  /** Its debit has been found among the wallet's outflows. */
  seen: boolean;
};

/** Card fundings and token purchases that no outflow has been matched to yet, plus everything still in flight. */
async function loadSpending(tx: Tx, scope: Scope, until: Date): Promise<Spending[]> {
  const [fundings, buys] = [
    await tx
      .select({ funding: cardFundings, seen: walletOutflows.id })
      .from(cardFundings)
      .leftJoin(walletOutflows, eq(walletOutflows.fundingId, cardFundings.id))
      .where(
        and(
          eq(cardFundings.walletId, scope.walletId),
          lte(cardFundings.initiatedAt, until),
          or(inArray(cardFundings.status, [...FUNDING_OPEN]), and(inArray(cardFundings.status, ["confirmed", "failed", "unresolved"]), isNull(walletOutflows.id))),
        ),
      )
      .orderBy(asc(cardFundings.initiatedAt)),
    await tx
      .select({ trade: trades, seen: walletOutflows.id })
      .from(trades)
      .leftJoin(walletOutflows, eq(walletOutflows.tradeId, trades.id))
      .where(
        and(
          eq(trades.walletId, scope.walletId),
          eq(trades.side, "buy"),
          notInArray(trades.status, ["quoted", "cancelled", "expired"]),
          or(inArray(trades.status, [...TRADE_IN_FLIGHT]), isNull(walletOutflows.id)),
        ),
      )
      .orderBy(asc(trades.createdAt)),
  ];
  return [
    ...fundings.map(({ funding: f, seen }): Spending => ({
      kind: "card_funding",
      id: f.id,
      // What the provider said it received is what left the wallet, whatever became of it afterwards.
      amountMicro: f.receivedMicro ?? (f.status === "confirmed" ? f.creditedMicro! + f.actualFeeMicro! : f.requestedMicro + f.estimatedFeeMicro),
      startedAt: f.initiatedAt,
      endedAt: f.status === "confirmed" ? f.confirmedAt : f.status === "unresolved" ? f.unresolvedAt : f.status === "failed" ? f.updatedAt : null,
      state: f.status === "confirmed" || f.status === "unresolved" ? "done" : f.status === "failed" ? "failed" : "in_flight",
      refs: [f.providerRef],
      exact: false,
      seen: seen !== null,
    })),
    ...buys.map(({ trade: t, seen }): Spending => ({
      kind: "trade",
      id: t.id,
      amountMicro: t.actualUsdcMicro ?? t.quotedUsdcMicro,
      startedAt: t.createdAt,
      endedAt: t.finalizedAt,
      state: t.status === "finalized" ? "done" : t.status === "failed" ? "failed" : "in_flight",
      refs: [t.signature, t.providerRef],
      exact: t.signature !== null,
      seen: seen !== null,
    })),
  ];
}

/**
 * Decides what each new outflow was. A shared reference settles it. Otherwise
 * an operation of exactly the same amount, at a time that fits, is taken to be
 * the cause. Returns null when an outflow can't be told apart from something
 * still in progress: guessing would either count money twice or overlook that
 * it left.
 */
function explain(outflows: Outflow[], spending: Spending[]): { outflow: Outflow; cause: Spending | null }[] | null {
  const explained: { outflow: Outflow; cause: Spending | null }[] = [];
  const claim = (outflow: Outflow, cause: Spending | undefined) => {
    if (cause) cause.seen = true;
    explained.push({ outflow, cause: cause ?? null });
  };
  const unexplained: Outflow[] = [];
  for (const outflow of outflows) {
    const byRef = spending.find((s) => !s.seen && s.refs.includes(outflow.ref));
    if (byRef) claim(outflow, byRef);
    else unexplained.push(outflow);
  }
  for (const outflow of unexplained) {
    const near = (a: Date, b: Date) => a.getTime() <= b.getTime() + CLOCK_SKEW_MS;
    const possible = spending.filter((s) => !s.seen && !s.exact && near(s.startedAt, outflow.at) && (s.endedAt === null || near(outflow.at, s.endedAt)));
    const byAmount = possible.find((s) => s.amountMicro === outflow.amountMicro);
    if (!byAmount && possible.some((s) => s.state === "in_flight")) return null;
    claim(outflow, byAmount);
  }
  return explained;
}

/**
 * Whether a returned or failed card funding may still be paying USDC back into
 * the wallet. An unresolved one isn't: no refund has been promised.
 */
async function moneyOnItsWay(tx: Tx, scope: Scope): Promise<boolean> {
  const since = new Date(Date.now() - IN_TRANSIT_MS);
  const [returned] = await tx
    .select({ id: ledgerEntries.id })
    .from(ledgerEntries)
    .where(and(eq(ledgerEntries.walletId, scope.walletId), eq(ledgerEntries.type, "return"), gt(ledgerEntries.createdAt, since)))
    .limit(1);
  if (returned) return true;
  const [failed] = await tx
    .select({ id: cardFundings.id })
    .from(cardFundings)
    .innerJoin(walletOutflows, eq(walletOutflows.fundingId, cardFundings.id))
    .where(and(eq(cardFundings.walletId, scope.walletId), eq(cardFundings.status, "failed"), gt(cardFundings.updatedAt, since)))
    .limit(1);
  return !!failed;
}

async function applyReading(tx: Tx, scope: Scope, reading: WalletReading, from: { trigger: CheckTrigger; source: string }): Promise<BalanceBasis> {
  const now = new Date();
  const [monitor] = await tx.select().from(walletMonitors).where(eq(walletMonitors.walletId, scope.walletId));
  const lots = (await eligibleSales(tx, scope)).map((s): Lot => ({ id: s.id, soldAt: s.soldAt, left: s.availableMicro }));
  const unused = () => sumBig(lots.map((l) => l.left));
  const unusedBeforeMicro = unused();

  let status: BalanceCheckStatus;
  let reason: BalanceReason | null = reading.reason;
  let attributableMicro = 0n;
  let cursor = monitor?.cursor ?? null;
  const found: { outflow: Outflow; cause: Spending | null; takes: Take[] }[] = [];
  let shortfall: Take[] = [];

  if (reading.status === "unavailable") {
    status = "unavailable";
  } else {
    const known = reading.outflows.length
      ? new Set((await tx.select({ ref: walletOutflows.ref }).from(walletOutflows).where(and(eq(walletOutflows.walletId, scope.walletId), inArray(walletOutflows.ref, reading.outflows.map((o) => o.ref))))).map((r) => r.ref))
      : new Set<string>();
    const spending = await loadSpending(tx, scope, now);
    const explained = explain(reading.outflows.filter((o) => !known.has(o.ref)), spending);
    if (!explained) {
      // Leave the cursor where it was, so these outflows are looked at again once things have settled.
      status = "incomplete";
      reason = "operation_in_progress";
    } else {
      cursor = reading.cursor;
      for (const e of explained) found.push({ ...e, takes: e.cause ? [] : takeOldest(lots, e.outflow.amountMicro, e.outflow.at) });

      const total = (list: Spending[]) => sumBig(list.map((s) => s.amountMicro));
      // Token purchases leave the recorded proceeds only when they finalize, but the wallet right away.
      const buys = spending.filter((s) => s.kind === "trade" && s.state === "in_flight");
      const gap = unused() - total(buys.filter((s) => s.seen)) - reading.balanceMicro;
      status = reading.status === "complete" ? "reconciled" : "incomplete";
      if (status === "reconciled" && gap > 0n) {
        if (await moneyOnItsWay(tx, scope)) {
          status = "shortfall";
          reason = "return_in_transit";
        } else {
          shortfall = takeOldest(lots, gap, now);
        }
      }
      if (status === "reconciled") {
        // Money that is about to leave can't be promised again, whichever side it's still counted on.
        const recently = now.getTime() - IN_TRANSIT_MS;
        const leaving = spending.filter((s) => !s.seen && (s.state === "in_flight" || (s.state === "done" && s.endedAt!.getTime() > recently)));
        const free = minBig(unused() - total(buys), reading.balanceMicro - total(leaving));
        attributableMicro = free > 0n ? free : 0n;
      }
    }
  }

  const withdrawnMicro = unusedBeforeMicro - unused();
  const changed = !monitor || monitor.status !== status || monitor.reason !== reason;
  const balanceMicro = reading.status === "unavailable" ? null : reading.balanceMicro;
  const asOf = reading.status === "unavailable" ? null : reading.asOf;
  let checkId = monitor?.lastCheckId ?? null;
  if (changed || found.length || withdrawnMicro > 0n || from.trigger === "card_funding") {
    const [check] = await tx
      .insert(walletBalanceChecks)
      .values({
        ...scope,
        ...from,
        status,
        reason,
        balanceMicro,
        asOf,
        slot: reading.status === "unavailable" ? null : reading.slot,
        unusedBeforeMicro,
        withdrawnMicro,
        unusedAfterMicro: unused(),
        attributableMicro,
      })
      .returning({ id: walletBalanceChecks.id });
    checkId = check!.id;
  }
  for (const { outflow, cause, takes } of found) {
    const [row] = await tx
      .insert(walletOutflows)
      .values({
        ...scope,
        ref: outflow.ref,
        kind: cause?.kind ?? "external",
        fundingId: cause?.kind === "card_funding" ? cause.id : null,
        tradeId: cause?.kind === "trade" ? cause.id : null,
        amountMicro: outflow.amountMicro,
        fromProceedsMicro: sumBig(takes.map((t) => t.amountMicro)),
        slot: outflow.slot,
        occurredAt: outflow.at,
        balanceCheckId: checkId!,
      })
      .returning({ id: walletOutflows.id });
    await withdrawProceeds(tx, scope, takes, { balanceCheckId: checkId!, at: outflow.at, key: row!.id });
  }
  await withdrawProceeds(tx, scope, shortfall, { balanceCheckId: checkId!, at: asOf ?? now, key: checkId! });

  const failures = status === "incomplete" || status === "unavailable" ? (monitor?.failures ?? 0) + 1 : 0;
  const state = {
    status,
    reason,
    attributableMicro,
    cursor,
    failures,
    checkedAt: now,
    lastCheckId: checkId,
    // A failed read says nothing new about the balance, so the last known one stays, with its own date.
    ...(balanceMicro === null ? {} : { balanceMicro, asOf }),
    ...(status === "reconciled" ? { reconciledAt: now } : {}),
  };
  await tx.insert(walletMonitors).values({ ...scope, ...state }).onConflictDoUpdate({ target: walletMonitors.walletId, set: state });

  if (withdrawnMicro > 0n) {
    await audit(tx, {
      action: "wallet.proceeds_withdrawn",
      ...scope,
      entityType: "wallet_balance_check",
      entityId: checkId!,
      detail: { trigger: from.trigger, withdrawnMicro: `${withdrawnMicro}`, unmatchedMicro: `${sumBig(shortfall.map((t) => t.amountMicro))}`, balanceMicro: `${balanceMicro}`, unusedMicro: `${unused()}` },
    });
  }
  if (changed) {
    await audit(tx, { action: "wallet.check_status", ...scope, entityType: "wallet_balance_check", entityId: checkId!, detail: { trigger: from.trigger, from: monitor?.status ?? null, to: status, reason } });
  }
  return { status, reason, balanceMicro, asOf, unusedMicro: unused(), attributableMicro, checkId, failures };
}
