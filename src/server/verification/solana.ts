import { and, desc, eq } from "drizzle-orm";
import type { SaleOutcome } from "@/lib/evidence";
import type { SaleReason } from "@/lib/labels";
import { schema, type Tx } from "../db";
import type { Scope } from "../money-trail/ledger";
import { swapVenue, USDC_MINT, WRAPPED_SOL_MINT } from "../solana/programs";
import { assertMainnet, getTransaction, RpcError } from "../solana/rpc";
import { ownerChange, parsedTransaction, solGivenUp, tokenAccounts, tokenEffect, type Instruction, type ParsedTransaction, type TokenEffect } from "../solana/transaction";

const { saleVerifications } = schema;

export type ExpectedSale = {
  signature: string;
  wallet: string;
  mint: string;
  /** The most the user agreed to sell, in base units. */
  orderedAmount: bigint;
  /** The order didn't exist before this, so its transaction can't be older. */
  notBefore: Date;
};

export type SaleVerification =
  | { outcome: "verified"; reason: null; netUsdcMicro: bigint; tokenAmount: bigint; at: Date; slot: number; venues: string[]; usdcAccounts: string[] }
  | { outcome: Exclude<SaleOutcome, "verified">; reason: SaleReason };

const no = (outcome: Exclude<SaleOutcome, "verified">, reason: SaleReason): SaleVerification => ({ outcome, reason });

/** Whether asking again could give a different answer. */
export const isInconclusive = (v: { outcome: SaleOutcome }) => v.outcome === "incomplete" || v.outcome === "unavailable";

type Step = { instruction: Instruction; effect: TokenEffect | null; inSwap: boolean };

/**
 * Puts instructions in the order they ran and marks everything that ran inside
 * a recognised swap, including the calls the swap made to other programs.
 * Returns null when the RPC data doesn't show which call made which.
 */
function readSteps(tx: ParsedTransaction): { steps: Step[]; venues: string[] } | null {
  const inner = tx.meta?.innerInstructions;
  if (!inner) return null;
  const steps: Step[] = [];
  const venues = new Set<string>();
  for (const [index, top] of tx.transaction.message.instructions.entries()) {
    const calls = inner.filter((g) => g.index === index).flatMap((g) => g.instructions);
    /** Call depth of the swap we're inside, if any. The top instruction is depth 1. */
    let swapDepth: number | null = null;
    for (const [n, instruction] of [top, ...calls].entries()) {
      const depth = n === 0 ? 1 : (instruction.stackHeight ?? null);
      if (swapDepth !== null && depth === null && swapDepth > 1) return null;
      if (swapDepth !== null && depth !== null && depth <= swapDepth) swapDepth = null;
      const venue = swapVenue(instruction.programId, instruction.data);
      if (swapDepth === null && venue) {
        if (depth === null) return null;
        swapDepth = depth;
        venues.add(venue);
      }
      steps.push({ instruction, effect: tokenEffect(instruction), inSwap: swapDepth !== null });
    }
  }
  return { steps, venues: [...venues] };
}

/**
 * Decides whether a transaction is a genuine sale of one token for USDC by one
 * wallet. Losing a token and receiving USDC in the same transaction isn't
 * enough: both have to happen inside a recognised swap, on the wallet's own
 * authority, with nothing unexplained left over. Anything short of that is
 * reported as what it is, never as a sale.
 */
export function evaluateSale(raw: unknown, expected: ExpectedSale): SaleVerification {
  if (raw === null) return no("unavailable", "not_found");
  const result = parsedTransaction.safeParse(raw);
  if (!result.success || result.data.transaction.signatures[0] !== expected.signature) return no("incomplete", "malformed_response");
  const tx = result.data;
  if (!tx.meta) return no("incomplete", "missing_data");
  if (tx.meta.err !== null) return no("rejected", "failed_on_chain");

  const { wallet, mint } = expected;
  if (!tx.transaction.message.accountKeys.some((k) => k.pubkey === wallet && k.signer)) return no("rejected", "wallet_did_not_sign");
  if (!tx.blockTime) return no("incomplete", "no_block_time");
  const at = new Date(tx.blockTime * 1000);
  if (at < expected.notBefore) return no("rejected", "before_order");

  const accounts = tokenAccounts(tx);
  const read = readSteps(tx);
  if (!accounts || !read) return no("incomplete", "missing_data");
  const usdc = ownerChange(tx, wallet, USDC_MINT)!;
  if (usdc.delta <= 0n) return no("rejected", "no_usdc_received");
  // Native SOL is wrapped inside the transaction, so its token balances can't rule a sale out. See below.
  if (mint !== WRAPPED_SOL_MINT && ownerChange(tx, wallet, mint)!.delta >= 0n) return no("rejected", "token_not_sold");
  if (!read.venues.length) return no("ambiguous", "no_recognised_swap");
  // Selling A for SOL and that SOL for USDC is a sale of A, so it can't also pass as a sale of SOL.
  for (const m of new Set([...accounts.values()].map((a) => a.mint))) {
    if (m !== mint && m !== USDC_MINT && ownerChange(tx, wallet, m)!.delta < 0n) return no("ambiguous", "other_tokens_moved");
  }

  // The wallet's token accounts, including any that were opened and closed along the way.
  const own = new Map<string, string>();
  for (const [pubkey, a] of accounts) {
    const owners = new Set([a.owner, a.ownerAfter].filter((o) => o !== null));
    if (!owners.has(wallet)) continue;
    if (owners.size > 1) return no("ambiguous", "account_changed_hands");
    own.set(pubkey, a.mint);
  }
  for (const { effect } of read.steps) if (effect?.kind === "open" && effect.owner === wallet) own.set(effect.account, effect.mint);

  const swapped = new Map<string, { out: bigint; in: bigint }>();
  const moved = new Map<string, bigint>();
  let usdcPaidOutside = 0n;
  for (const { effect, inSwap } of read.steps) {
    if (effect?.kind === "new_owner" && own.has(effect.account)) return no("ambiguous", "account_changed_hands");
    if (effect?.kind !== "move") continue;
    const [fromMint, toMint] = [effect.from === null ? undefined : own.get(effect.from), effect.to === null ? undefined : own.get(effect.to)];
    if (fromMint) moved.set(effect.from!, (moved.get(effect.from!) ?? 0n) - effect.sent);
    if (toMint) moved.set(effect.to!, (moved.get(effect.to!) ?? 0n) + effect.received);
    if (inSwap) {
      if (fromMint && effect.authority !== wallet) return no("ambiguous", "not_authorised_by_wallet");
      for (const [m, side, value] of [[fromMint, "out", effect.sent], [toMint, "in", effect.received]] as const) {
        if (!m) continue;
        const totals = swapped.get(m) ?? { out: 0n, in: 0n };
        totals[side] += value;
        swapped.set(m, totals);
      }
    } else if (toMint === USDC_MINT && !fromMint) {
      return no("ambiguous", "unexplained_usdc");
    } else if (fromMint === USDC_MINT && !toMint) {
      usdcPaidOutside += effect.sent;
    }
  }

  // Every recorded balance has to be explained by the movements we read. SOL accounts also change by wrapping.
  for (const [pubkey, m] of own) {
    if (m !== USDC_MINT && (m !== mint || m === WRAPPED_SOL_MINT)) continue;
    const a = accounts.get(pubkey);
    if ((a?.post ?? 0n) - (a?.pre ?? 0n) !== (moved.get(pubkey) ?? 0n)) return no("ambiguous", "amounts_disagree");
  }

  const net = (m: string) => { const t = swapped.get(m) ?? { out: 0n, in: 0n }; return t.out - t.in; };
  const tokenAmount = net(mint);
  const usdcReceived = -net(USDC_MINT);
  if (tokenAmount <= 0n || usdcReceived <= 0n) return no("ambiguous", "swap_does_not_match");
  // A route may pass through other tokens, but it can't spend or leave behind anything of its own.
  for (const [m, t] of swapped) if (m !== mint && m !== USDC_MINT && (t.out === 0n || t.out > t.in)) return no("ambiguous", "other_tokens_moved");
  if (mint === WRAPPED_SOL_MINT) {
    // SOL bought or received in the same transaction and passed on wasn't the wallet's to sell.
    const givenUp = solGivenUp(tx, wallet);
    if (givenUp === null) return no("incomplete", "missing_data");
    if (givenUp < tokenAmount) return no("rejected", "token_not_sold");
  }
  if (tokenAmount > expected.orderedAmount) return no("ambiguous", "more_than_ordered");
  const netUsdcMicro = usdcReceived - usdcPaidOutside;
  if (netUsdcMicro <= 0n) return no("rejected", "no_usdc_received");

  return { outcome: "verified", reason: null, netUsdcMicro, tokenAmount, at, slot: tx.slot, venues: read.venues, usdcAccounts: usdc.accounts.filter((a) => (moved.get(a) ?? 0n) > 0n) };
}

/** Looks the transaction up at `finalized` commitment on TRAZA's own Solana connection and evaluates it. */
export async function verifySaleOnSolana(expected: Omit<ExpectedSale, "signature"> & { signature: string | null }): Promise<SaleVerification> {
  if (!expected.signature) return no("unavailable", "no_signature");
  try {
    await assertMainnet();
    return evaluateSale(await getTransaction(expected.signature, "finalized"), { ...expected, signature: expected.signature });
  } catch (error) {
    if (!(error instanceof RpcError)) throw error;
    return no(error.reason === "malformed_response" || error.reason === "unsupported_version" ? "incomplete" : "unavailable", error.reason);
  }
}

/** Keeps the conclusion on record. Repeats of the same conclusion aren't written again. */
export async function recordVerification(tx: Tx, scope: Scope, tradeId: string, signature: string | null, v: SaleVerification) {
  const [last] = await tx.select().from(saleVerifications).where(and(eq(saleVerifications.tradeId, tradeId), eq(saleVerifications.walletId, scope.walletId))).orderBy(desc(saleVerifications.seq)).limit(1);
  if (last && last.outcome === v.outcome && last.reason === v.reason && last.signature === signature) return;
  await tx.insert(saleVerifications).values({
    ...scope,
    tradeId,
    signature,
    outcome: v.outcome,
    reason: v.reason,
    ...(v.outcome === "verified"
      ? { slot: BigInt(v.slot), netUsdcMicro: v.netUsdcMicro, tokenAmount: v.tokenAmount, venues: v.venues, usdcAccounts: v.usdcAccounts }
      : {}),
  });
}
