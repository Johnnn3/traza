import { and, eq, sql, type SQL } from "drizzle-orm";
import type { Environment } from "@/lib/evidence";
import { AppError } from "../errors";
import { db, schema, type Tx } from "../db";

const { allocations, ledgerEntries, saleProceeds, wallets } = schema;

/** Everything the engine does happens inside exactly one wallet and one environment. */
export type Scope = {
  walletId: string;
  environment: Environment;
  /** Scopes are spread into inserts, so a row or session (which has an id) must be narrowed with `scopeOf` first. */
  id?: never;
};

export const scopeOf = (s: { walletId: string; environment: Environment }): Scope => ({ walletId: s.walletId, environment: s.environment });

export type LedgerType = (typeof schema.ledgerTypeEnum.enumValues)[number];
export type LedgerEntry = typeof ledgerEntries.$inferSelect;
type SaleBucket = "availableMicro" | "reservedMicro" | "allocatedMicro" | "consumedMicro" | "feesMicro" | "redeployedMicro" | "withdrawnMicro" | "setAsideMicro" | "unresolvedMicro";
type AllocationBucket = "reservedMicro" | "heldMicro" | "consumedMicro" | "releasedMicro" | "setAsideMicro" | "unresolvedMicro";

/**
 * How each entry type moves money between buckets. This table is the whole
 * accounting model: posting applies it and reconciliation replays it.
 */
export const MOVEMENTS: Record<
  LedgerType,
  { sale: [SaleBucket | null, SaleBucket] | null; allocation: [AllocationBucket | null, AllocationBucket] | null }
> = {
  proceeds_recorded: { sale: [null, "availableMicro"], allocation: null },
  reserve: { sale: ["availableMicro", "reservedMicro"], allocation: [null, "reservedMicro"] },
  release: { sale: ["reservedMicro", "availableMicro"], allocation: ["reservedMicro", "releasedMicro"] },
  commit: { sale: ["reservedMicro", "allocatedMicro"], allocation: ["reservedMicro", "heldMicro"] },
  fee_spent: { sale: ["reservedMicro", "feesMicro"], allocation: ["reservedMicro", "consumedMicro"] },
  redeploy: { sale: ["availableMicro", "redeployedMicro"], allocation: null },
  consume: { sale: ["allocatedMicro", "consumedMicro"], allocation: ["heldMicro", "consumedMicro"] },
  restore: { sale: ["consumedMicro", "allocatedMicro"], allocation: ["consumedMicro", "heldMicro"] },
  return: { sale: ["allocatedMicro", "availableMicro"], allocation: ["heldMicro", "releasedMicro"] },
  // USDC that left the wallet outside TRAZA. There is no way back: a later deposit isn't sale proceeds.
  withdraw: { sale: ["availableMicro", "withdrawnMicro"], allocation: null },
  // Card credit a purchase with no USD figure may have used, and its release once that is known.
  set_aside: { sale: ["allocatedMicro", "setAsideMicro"], allocation: ["heldMicro", "setAsideMicro"] },
  put_back: { sale: ["setAsideMicro", "allocatedMicro"], allocation: ["setAsideMicro", "heldMicro"] },
  // Money the provider received without crediting the card. It never becomes available again: `unstrand`
  // is posted only together with the `commit` or `fee_spent` that puts it on the card after all, and the
  // database refuses to release any amount that was ever stranded.
  strand: { sale: ["reservedMicro", "unresolvedMicro"], allocation: ["reservedMicro", "unresolvedMicro"] },
  unstrand: { sale: ["unresolvedMicro", "reservedMicro"], allocation: ["unresolvedMicro", "reservedMicro"] },
};

const bucketsOf = <K extends "sale" | "allocation">(kind: K) =>
  [...new Set(Object.values(MOVEMENTS).flatMap((m) => m[kind] ?? []).filter((b) => b !== null))] as (K extends "sale" ? SaleBucket : AllocationBucket)[];

/** What each entry type does to the credit a slice holds on the card: adds to it, takes from it, or neither. */
export const heldChange = (type: LedgerType): 1n | -1n | 0n => {
  const move = MOVEMENTS[type].allocation;
  return move?.[1] === "heldMicro" ? 1n : move?.[0] === "heldMicro" ? -1n : 0n;
};

export type Posting = {
  type: LedgerType;
  amountMicro: bigint;
  idempotencyKey: string;
  occurredAt: Date;
  saleProceedsId?: string | null;
  allocationId?: string | null;
  fundingId?: string | null;
  purchaseId?: string | null;
  tradeId?: string | null;
  refundId?: string | null;
  reversalId?: string | null;
  balanceCheckId?: string | null;
  reversesId?: string | null;
};

/**
 * Appends one entry and applies it to the bucket projections. Nothing else in
 * the codebase writes to those columns after insertion.
 */
export async function post(tx: Tx, scope: Scope, p: Posting): Promise<LedgerEntry> {
  const [entry] = await tx.insert(ledgerEntries).values({ ...scope, ...p }).returning();
  const move = MOVEMENTS[p.type];

  // `proceeds_recorded` and `reserve` create their target bucket with the row itself.
  if (p.saleProceedsId && move.sale?.[0]) {
    const [from, to] = move.sale as [SaleBucket, SaleBucket];
    await tx
      .update(saleProceeds)
      .set({ [from]: sql`${saleProceeds[from]} - ${p.amountMicro}`, [to]: sql`${saleProceeds[to]} + ${p.amountMicro}` } as Record<string, SQL>)
      .where(and(eq(saleProceeds.id, p.saleProceedsId), eq(saleProceeds.walletId, scope.walletId)));
  }
  if (p.allocationId && move.allocation?.[0]) {
    const [from, to] = move.allocation as [AllocationBucket, AllocationBucket];
    await tx
      .update(allocations)
      .set({ [from]: sql`${allocations[from]} - ${p.amountMicro}`, [to]: sql`${allocations[to]} + ${p.amountMicro}` } as Record<string, SQL>)
      .where(and(eq(allocations.id, p.allocationId), eq(allocations.walletId, scope.walletId)));
  }
  return entry!;
}

/**
 * Runs `fn` in a transaction holding the wallet's row lock. Every engine
 * operation takes this one lock first, so operations on a wallet are strictly
 * serial and can't deadlock with each other. Different wallets don't wait.
 */
export async function withWalletLock<T>(scope: Scope, fn: (tx: Tx) => Promise<T>, outer?: Tx): Promise<T> {
  const run = async (tx: Tx) => {
    const [row] = await tx
      .select({ retiredAt: wallets.retiredAt })
      .from(wallets)
      .where(and(eq(wallets.id, scope.walletId), eq(wallets.environment, scope.environment)))
      .for("update");
    if (!row) throw new AppError("not_found", "We couldn't find that wallet in this environment.");
    if (row.retiredAt) throw new AppError("conflict", "This demo workspace was reset. Reload the page to continue.");
    return fn(tx);
  };
  return outer ? run(outer) : db().transaction(run);
}

/** Replays the ledger and returns every projected bucket that disagrees with it. Empty means healthy. */
export async function reconcile(scope: Scope): Promise<string[]> {
  const inScope = <T extends typeof saleProceeds | typeof allocations | typeof ledgerEntries>(t: T) =>
    and(eq(t.walletId, scope.walletId), eq(t.environment, scope.environment));
  const [entries, sales, allocs] = await db().transaction(
    async (tx) => [
      await tx.select().from(ledgerEntries).where(inScope(ledgerEntries)).orderBy(ledgerEntries.seq),
      await tx.select().from(saleProceeds).where(inScope(saleProceeds)),
      await tx.select().from(allocations).where(inScope(allocations)),
    ] as const,
    { isolationLevel: "repeatable read" },
  );

  const saleTotals = new Map<string, bigint>();
  const allocationTotals = new Map<string, bigint>();
  const add = (map: Map<string, bigint>, key: string, v: bigint) => map.set(key, (map.get(key) ?? 0n) + v);
  for (const e of entries) {
    const { sale, allocation } = MOVEMENTS[e.type];
    if (sale && e.saleProceedsId) {
      if (sale[0]) add(saleTotals, `${e.saleProceedsId}.${sale[0]}`, -e.amountMicro);
      add(saleTotals, `${e.saleProceedsId}.${sale[1]}`, e.amountMicro);
    }
    if (allocation && e.allocationId) {
      if (allocation[0]) add(allocationTotals, `${e.allocationId}.${allocation[0]}`, -e.amountMicro);
      add(allocationTotals, `${e.allocationId}.${allocation[1]}`, e.amountMicro);
    }
  }

  const problems: string[] = [];
  const compare = (kind: string, id: string, bucket: string, actual: bigint, expected = 0n) => {
    if (actual !== expected) problems.push(`${kind} ${id} ${bucket}: projected ${actual}, ledger ${expected}`);
  };
  for (const s of sales) for (const b of bucketsOf("sale")) compare("sale", s.id, b, s[b], saleTotals.get(`${s.id}.${b}`));
  for (const a of allocs) for (const b of bucketsOf("allocation")) compare("allocation", a.id, b, a[b], allocationTotals.get(`${a.id}.${b}`));
  return problems;
}
