import { and, asc, eq, gt, gte, inArray, lte, ne, or, sql } from "drizzle-orm";
import type { AttributionStatus } from "@/lib/evidence";
import { minBig, sumBig } from "@/lib/money";
import { audit } from "../audit";
import { schema, type Tx } from "../db";
import { heldChange, post, type LedgerEntry, type Scope } from "./ledger";

const { allocations, cardFundings, cardPurchases, ledgerEntries, refunds, reversals } = schema;

type Purchase = typeof cardPurchases.$inferSelect;
type Refund = typeof refunds.$inferSelect;
type Reversal = typeof reversals.$inferSelect;

/**
 * A funding in one of these states may already have put credit on the card.
 * "unresolved" isn't one of them: the provider said that the card didn't get it.
 * Neither is "awaiting_payment": the provider said that nobody has paid yet.
 */
export const FUNDING_IN_FLIGHT = ["reserved", "processing", "unknown"] as const;
/** Every funding that has no outcome yet. */
export const FUNDING_OPEN = ["awaiting_payment", ...FUNDING_IN_FLIGHT] as const;

/* ---------- restoring what a purchase used ---------- */

const mine = (scope: Scope, purchaseId: string) => and(eq(ledgerEntries.walletId, scope.walletId), eq(ledgerEntries.purchaseId, purchaseId));

/** Entries of one kind, each with whatever later entries haven't undone, in posting order. */
async function openEntries(tx: Tx, where: ReturnType<typeof and>, type: "consume" | "set_aside", undo: "restore" | "put_back") {
  const entries = await tx.select().from(ledgerEntries).where(and(where, eq(ledgerEntries.type, type))).orderBy(asc(ledgerEntries.seq));
  if (!entries.length) return [];
  const undone = await tx
    .select({ reversesId: ledgerEntries.reversesId, total: sql<string>`sum(${ledgerEntries.amountMicro})` })
    .from(ledgerEntries)
    .where(and(eq(ledgerEntries.type, undo), inArray(ledgerEntries.reversesId, entries.map((e) => e.id))))
    .groupBy(ledgerEntries.reversesId);
  const byId = new Map(undone.map((r) => [r.reversesId, BigInt(r.total)]));
  return entries.map((entry) => ({ entry, left: entry.amountMicro - (byId.get(entry.id) ?? 0n) })).filter((e) => e.left > 0n);
}

export type RestorePlan = { entry: LedgerEntry; take: bigint }[];

/** Returns up to `amount` to the exact slices the purchase used, first consumed first restored. */
export async function planRestore(tx: Tx, scope: Scope, purchaseId: string, amount: bigint) {
  const plan: RestorePlan = [];
  let left = amount;
  for (const open of await openEntries(tx, mine(scope, purchaseId), "consume", "restore")) {
    if (left === 0n) break;
    const take = minBig(left, open.left);
    left -= take;
    plan.push({ entry: open.entry, take });
  }
  return { plan, total: amount - left };
}

export async function applyRestore(tx: Tx, scope: Scope, plan: RestorePlan, source: { refundId?: string; reversalId?: string; purchaseId: string; at: Date }) {
  for (const { entry, take } of plan) {
    await post(tx, scope, {
      type: "restore",
      amountMicro: take,
      saleProceedsId: entry.saleProceedsId,
      allocationId: entry.allocationId,
      fundingId: entry.fundingId,
      purchaseId: source.purchaseId,
      refundId: source.refundId,
      reversalId: source.reversalId,
      reversesId: entry.id,
      occurredAt: source.at,
      idempotencyKey: `restore:${source.refundId ?? source.reversalId}:${entry.id}`,
    });
  }
}

/**
 * A refund can be recorded before the credit behind its purchase is known.
 * Once that credit is matched, the refund still has to give it back, at the
 * time the refund happened. Returns whether anything was restored.
 */
async function restoreOwed(tx: Tx, scope: Scope, purchaseId: string, returned: { refunds: Refund[]; reversal: Reversal | undefined }) {
  const done = await tx
    .select({ refundId: ledgerEntries.refundId, reversalId: ledgerEntries.reversalId, total: sql<string>`sum(${ledgerEntries.amountMicro})` })
    .from(ledgerEntries)
    .where(and(mine(scope, purchaseId), eq(ledgerEntries.type, "restore")))
    .groupBy(ledgerEntries.refundId, ledgerEntries.reversalId);
  const restored = new Map(done.map((r) => [r.refundId ?? r.reversalId, BigInt(r.total)]));
  const sources = [
    ...returned.refunds.map((r) => ({ id: r.id, at: r.occurredAt, usd: r.usdMicro, link: { refundId: r.id } })),
    ...(returned.reversal ? [{ id: returned.reversal.id, at: returned.reversal.occurredAt, usd: returned.reversal.amountMicro, link: { reversalId: returned.reversal.id } }] : []),
  ].sort((a, b) => a.at.getTime() - b.at.getTime());

  let any = false;
  for (const source of sources) {
    const owed = (source.usd ?? 0n) - (restored.get(source.id) ?? 0n);
    if (owed <= 0n) continue;
    const { plan } = await planRestore(tx, scope, purchaseId, owed);
    await applyRestore(tx, scope, plan, { ...source.link, purchaseId, at: source.at });
    any ||= plan.length > 0;
  }
  return any;
}

/* ---------- credit set aside for purchases without a USD figure ---------- */

/**
 * Releases credit that was set aside, newest entry first, up to `amount` when
 * given. Returns the time the oldest released credit reached the card, or null
 * when there was nothing to release.
 */
export async function putBack(
  tx: Tx,
  scope: Scope,
  from: { purchaseId: string } | { allocationId: string },
  input: { at: Date; key: string; reversalId?: string; amount?: bigint },
): Promise<Date | null> {
  const where = "purchaseId" in from ? mine(scope, from.purchaseId) : and(eq(ledgerEntries.walletId, scope.walletId), eq(ledgerEntries.allocationId, from.allocationId));
  const open = (await openEntries(tx, where, "set_aside", "put_back")).reverse();
  let left = input.amount ?? sumBig(open.map((o) => o.left));
  const slices = new Set<string>();
  for (const { entry, left: available } of open) {
    if (left === 0n) break;
    const take = minBig(left, available);
    left -= take;
    slices.add(entry.allocationId!);
    await post(tx, scope, {
      type: "put_back",
      amountMicro: take,
      saleProceedsId: entry.saleProceedsId,
      allocationId: entry.allocationId,
      fundingId: entry.fundingId,
      purchaseId: entry.purchaseId,
      reversalId: input.reversalId,
      reversesId: entry.id,
      occurredAt: input.at,
      idempotencyKey: `put_back:${input.key}:${entry.id}`,
    });
  }
  if (!slices.size) return null;
  const [first] = await tx
    .select({ at: cardFundings.confirmedAt })
    .from(allocations)
    .innerJoin(cardFundings, eq(cardFundings.id, allocations.fundingId))
    .where(inArray(allocations.id, [...slices]))
    .orderBy(asc(cardFundings.confirmedAt))
    .limit(1);
  return first?.at ?? null;
}

/* ---------- matching purchases with card credit ---------- */

/** One slice of card credit and every change to it, at the time each change really happened. */
type CreditLine = { slice: typeof allocations.$inferSelect; confirmedAt: number; changes: Map<number, bigint> };

const addChange = (line: CreditLine, at: number, delta: bigint) => line.changes.set(at, (line.changes.get(at) ?? 0n) + delta);

/** Slices that still hold credit, in the order purchases use them. */
async function creditLines(tx: Tx, scope: Scope, cardId: string): Promise<CreditLine[]> {
  const rows = await tx
    .select({ slice: allocations, confirmedAt: cardFundings.confirmedAt })
    .from(allocations)
    .innerJoin(cardFundings, eq(cardFundings.id, allocations.fundingId))
    .where(
      and(
        eq(allocations.walletId, scope.walletId),
        eq(allocations.environment, scope.environment),
        eq(allocations.kind, "principal"),
        gt(allocations.heldMicro, 0n),
        eq(cardFundings.cardId, cardId),
        eq(cardFundings.status, "confirmed"),
      ),
    )
    .orderBy(asc(cardFundings.confirmedAt), asc(cardFundings.seq), asc(allocations.position));
  if (!rows.length) return [];
  const entries = await tx
    .select({ allocationId: ledgerEntries.allocationId, type: ledgerEntries.type, amountMicro: ledgerEntries.amountMicro, occurredAt: ledgerEntries.occurredAt })
    .from(ledgerEntries)
    .where(and(eq(ledgerEntries.walletId, scope.walletId), inArray(ledgerEntries.allocationId, rows.map((r) => r.slice.id))));
  const lines = rows.map((r): CreditLine => ({ slice: r.slice, confirmedAt: r.confirmedAt!.getTime(), changes: new Map() }));
  const byId = new Map(lines.map((l) => [l.slice.id, l]));
  for (const e of entries) {
    const sign = heldChange(e.type);
    if (sign !== 0n) addChange(byId.get(e.allocationId!)!, e.occurredAt.getTime(), sign * e.amountMicro);
  }
  return lines;
}

/**
 * How much of a slice a purchase at `time` could have used: the lowest balance
 * the slice has had from that moment on. Credit that a later purchase already
 * used isn't there any more, and credit that came back later wasn't there yet.
 */
function usableAt(line: CreditLine, time: number): bigint {
  let balance = 0n;
  let lowest: bigint | undefined;
  for (const [at, delta] of [...line.changes].sort((a, b) => a[0] - b[0])) {
    if (at > time) lowest = lowest === undefined ? balance : minBig(lowest, balance);
    balance += delta;
  }
  lowest = lowest === undefined ? balance : minBig(lowest, balance);
  return lowest > 0n ? lowest : 0n;
}

export type SettleTrigger =
  | "purchase_recorded"
  | "purchase_priced"
  | "purchase_reversed"
  | "refund_recorded"
  | "funding_confirmed"
  | "funding_unresolved"
  | "funding_closed";

/**
 * Matches a card's purchases with its credit, in the order things happened
 * rather than the order they were reported. Called after anything that adds
 * credit or settles a purchase, and safe to repeat: what a purchase still needs
 * is worked out from the ledger, so a second run finds nothing to do.
 *
 * - Links already made never move. New credit only fills what is still missing.
 * - A purchase waits, visibly pending, while an earlier funding has no outcome.
 * - A purchase with no USD figure sets aside all the credit it could have used,
 *   so nothing later is attributed to money it may already have spent.
 *
 * `since` is when the new credit became usable. Null means no new credit: only
 * purchases that were waiting are looked at.
 */
export async function settleCard(tx: Tx, scope: Scope, cardId: string, input: { since: Date | null; trigger: SettleTrigger; recorded?: string }) {
  const open = await tx
    .select()
    .from(cardPurchases)
    .where(
      and(
        eq(cardPurchases.walletId, scope.walletId),
        eq(cardPurchases.environment, scope.environment),
        eq(cardPurchases.cardId, cardId),
        eq(cardPurchases.status, "completed"),
        or(
          eq(cardPurchases.attribution, "pending"),
          input.since ? and(ne(cardPurchases.attribution, "attributed"), gte(cardPurchases.occurredAt, input.since)) : undefined,
        ),
      ),
    )
    .orderBy(asc(cardPurchases.occurredAt), asc(cardPurchases.seq));
  if (!open.length) return;

  const ids = open.map((p) => p.id);
  const used = await tx
    .select({ purchaseId: ledgerEntries.purchaseId, allocationId: ledgerEntries.allocationId, saleProceedsId: ledgerEntries.saleProceedsId, type: ledgerEntries.type, amountMicro: ledgerEntries.amountMicro })
    .from(ledgerEntries)
    .where(and(eq(ledgerEntries.walletId, scope.walletId), inArray(ledgerEntries.purchaseId, ids), inArray(ledgerEntries.type, ["consume", "set_aside"])));
  const refundRows = await tx.select().from(refunds).where(inArray(refunds.purchaseId, ids));
  const reversalRows = await tx.select().from(reversals).where(inArray(reversals.purchaseId, ids));
  const inFlight = await tx
    .select({ at: cardFundings.initiatedAt })
    .from(cardFundings)
    .where(
      and(
        eq(cardFundings.walletId, scope.walletId),
        eq(cardFundings.cardId, cardId),
        inArray(cardFundings.status, [...FUNDING_IN_FLIGHT]),
        lte(cardFundings.initiatedAt, open.at(-1)!.occurredAt),
      ),
    )
    .orderBy(asc(cardFundings.initiatedAt))
    .limit(1);
  let lines = await creditLines(tx, scope, cardId);

  for (const purchase of open) {
    const time = purchase.occurredAt.getTime();
    const before = used.filter((u) => u.purchaseId === purchase.id);
    const reversal = reversalRows.find((r) => r.purchaseId === purchase.id);
    // The earliest funding that had started by then and still has no outcome.
    const waitingFor = inFlight[0] && inFlight[0].at.getTime() <= time ? inFlight[0].at.getTime() : null;

    const take = async (type: "consume" | "set_aside", line: CreditLine, amountMicro: bigint) => {
      const repeats = before.filter((u) => u.type === type && u.allocationId === line.slice.id).length;
      await post(tx, scope, {
        type,
        amountMicro,
        saleProceedsId: line.slice.saleProceedsId,
        allocationId: line.slice.id,
        fundingId: line.slice.fundingId,
        purchaseId: purchase.id,
        occurredAt: purchase.occurredAt,
        idempotencyKey: `${type}:${purchase.id}:${line.slice.id}${repeats ? `:${repeats + 1}` : ""}`,
      });
      addChange(line, time, -amountMicro);
      before.push({ purchaseId: purchase.id, allocationId: line.slice.id, saleProceedsId: line.slice.saleProceedsId, type, amountMicro });
    };

    let moved = 0n;
    let attribution: AttributionStatus;
    if (purchase.usdMicro === null) {
      for (const line of lines) {
        if (reversal || line.confirmedAt > time) break;
        const amount = usableAt(line, time);
        if (amount === 0n) continue;
        await take("set_aside", line, amount);
        moved += amount;
      }
      attribution = "unable_to_verify";
    } else {
      const consumed = () => before.filter((u) => u.type === "consume");
      // Reversed without a known USD amount: the credit can't be given back, so don't take any more.
      let left = reversal && reversal.amountMicro === null ? 0n : purchase.usdMicro - sumBig(consumed().map((u) => u.amountMicro));
      for (const line of lines) {
        // Credit from before the unfinished funding is used first whatever its outcome, so it's safe to match now.
        if (left === 0n || line.confirmedAt > time || (waitingFor !== null && line.confirmedAt > waitingFor)) break;
        const amount = minBig(left, usableAt(line, time));
        if (amount === 0n) continue;
        await take("consume", line, amount);
        left -= amount;
        moved += amount;
      }
      const returned = { refunds: refundRows.filter((r) => r.purchaseId === purchase.id), reversal };
      // Restored credit can land on slices that were empty when the lines were read.
      if (moved > 0n && (await restoreOwed(tx, scope, purchase.id, returned))) lines = await creditLines(tx, scope, cardId);

      const backed = sumBig(consumed().filter((u) => u.saleProceedsId).map((u) => u.amountMicro));
      attribution = left > 0n && waitingFor !== null ? "pending" : backed === 0n ? "unattributed" : backed === purchase.usdMicro ? "attributed" : "partial";
    }

    if (attribution !== purchase.attribution) await tx.update(cardPurchases).set({ attribution }).where(eq(cardPurchases.id, purchase.id));
    if (attribution !== purchase.attribution || moved > 0n || purchase.id === input.recorded) {
      await audit(tx, {
        action: "purchase.attribution_settled",
        ...scope,
        entityType: "card_purchase",
        entityId: purchase.id,
        detail: { trigger: input.trigger, from: purchase.id === input.recorded ? null : purchase.attribution, to: attribution, [purchase.usdMicro === null ? "setAsideMicro" : "matchedMicro"]: `${moved}` },
      });
    }
  }
}

export const purchaseById = async (tx: Tx, id: string): Promise<Purchase> => (await tx.select().from(cardPurchases).where(eq(cardPurchases.id, id)))[0]!;
