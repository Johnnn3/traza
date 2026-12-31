import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import type { BalanceReason } from "@/lib/labels";
import { sumBig } from "@/lib/money";
import { db, schema } from "../db";
import { USDC_MINT } from "../solana/programs";
import { assertMainnet, getBlockTime, getSignatures, getTokenAccounts, getTransaction, RpcError, type SignatureInfo } from "../solana/rpc";
import { ownerChange, parsedTransaction } from "../solana/transaction";
import type { BalanceSource, Outflow, WalletReading } from "./source";

const { saleVerifications } = schema;

/** Transactions read per check. A busier wallet catches up over several checks. */
export const MAX_TRANSACTIONS = 60;
const PAGE = 1_000;
const MAX_PAGES = 5;
const PARALLEL = 5;
/** Reading stops here and carries on at the next check, so nobody waits long for a busy wallet. */
const TIME_BUDGET_MS = 20_000;
/** A balance from a block older than this comes from a node that has fallen behind. */
const MAX_AGE_MS = 90_000;

/** The last transaction already handled for each of the wallet's USDC accounts. */
const cursorShape = z.object({ accounts: z.record(z.string(), z.string()) }).catch({ accounts: {} });

/**
 * Follows a wallet's USDC on Solana from its first verified sale onwards.
 *
 * It watches every USDC account the wallet owns, every account a sale paid
 * into (even if it was closed since), and any other account of the wallet's
 * that those transactions reveal. The balance is read first and history second,
 * with history required to reach at least the balance's slot, so an outflow
 * that lowered the balance can't be missing from the history.
 */
export class SolanaBalanceSource implements BalanceSource {
  readonly id = "solana-rpc";
  readonly environment = "live" as const;

  async read(input: { walletId: string; address: string; cursor: object | null }): Promise<WalletReading> {
    try {
      return await this.scan(input.walletId, input.address, cursorShape.parse(input.cursor).accounts);
    } catch (error) {
      if (error instanceof RpcError) return { status: "unavailable", reason: error.reason };
      throw error;
    }
  }

  private async scan(walletId: string, address: string, saved: Record<string, string>): Promise<WalletReading> {
    const deadline = Date.now() + TIME_BUDGET_MS;
    await assertMainnet();
    const sales = await db()
      .select({ slot: saleVerifications.slot, accounts: saleVerifications.usdcAccounts })
      .from(saleVerifications)
      .where(and(eq(saleVerifications.walletId, walletId), eq(saleVerifications.outcome, "verified")))
      .orderBy(asc(saleVerifications.slot));
    const firstSale = sales.length ? Number(sales[0]!.slot) : null;
    // The node has to have seen the latest sale, or the balance would look short.
    const held = await getTokenAccounts(address, USDC_MINT, sales.length ? Number(sales.at(-1)!.slot) : undefined);
    const blockTime = await getBlockTime(held.slot);
    if (blockTime === null || Date.now() - blockTime * 1000 > MAX_AGE_MS) throw new RpcError("node_behind");

    const bookmarks = new Map(Object.entries(saved));
    const outflows = new Map<string, Outflow>();
    const watched = new Set([...bookmarks.keys(), ...held.accounts.map((a) => a.pubkey), ...sales.flatMap((s) => s.accounts)]);
    const read = new Set<string>();
    let unfinished: BalanceReason | null = null;
    try {
      // Grows while it runs: a transaction can reveal another account of the same wallet.
      for (const account of firstSale === null ? [] : watched) {
        const history = await this.history(account, { until: bookmarks.get(account), firstSale: firstSale!, slot: held.slot });
        for (let done = 0; done < history.length; done += PARALLEL) {
          if (read.size >= MAX_TRANSACTIONS || Date.now() > deadline) {
            unfinished = "catching_up";
            break;
          }
          const batch = history.slice(done, done + PARALLEL);
          const fresh = batch.filter((s) => s.err === null && !read.has(s.signature));
          for (const { signature, outflow, accounts } of await Promise.all(fresh.map((s) => this.usdcChange(s, address)))) {
            read.add(signature);
            if (outflow) outflows.set(signature, outflow);
            for (const found of accounts) watched.add(found);
          }
          bookmarks.set(account, batch.at(-1)!.signature);
        }
        if (unfinished) break;
      }
    } catch (error) {
      // Keep what was read before the node stopped answering, so the next check starts further on.
      if (!(error instanceof RpcError) || !read.size) throw error;
      unfinished = error.reason;
    }

    return {
      status: unfinished ? "incomplete" : "complete",
      reason: unfinished,
      // Frozen USDC can't be spent, so it can't stand behind a card funding.
      balanceMicro: sumBig(held.accounts.filter((a) => !a.frozen).map((a) => a.amount)),
      asOf: new Date(blockTime * 1000),
      slot: BigInt(held.slot),
      outflows: [...outflows.values()].sort((a, b) => Number(a.slot! - b.slot!)),
      cursor: { accounts: Object.fromEntries(bookmarks) },
    };
  }

  /** One account's transactions since the bookmark, oldest first, up to the slot the balance was read at. */
  private async history(account: string, { until, firstSale, slot }: { until: string | undefined; firstSale: number; slot: number }): Promise<SignatureInfo[]> {
    const rows: SignatureInfo[] = [];
    let before: string | undefined;
    for (let page = 0; ; page++) {
      if (page === MAX_PAGES) throw new RpcError("too_much_history");
      const batch = await getSignatures(account, { limit: PAGE, ...(before ? { before } : {}), ...(until ? { until } : {}), minContextSlot: slot });
      rows.push(...batch.filter((s) => s.slot >= firstSale && s.slot <= slot));
      if (batch.length < PAGE || batch.at(-1)!.slot < firstSale) return rows.reverse();
      before = batch.at(-1)!.signature;
    }
  }

  private async usdcChange(s: SignatureInfo, address: string) {
    const raw = await getTransaction(s.signature, "confirmed");
    // Listed a moment ago but not found: the history has a hole, so nothing can be concluded from it.
    if (raw === null) throw new RpcError("history_unavailable");
    const tx = parsedTransaction.safeParse(raw);
    const change = tx.success ? ownerChange(tx.data, address, USDC_MINT) : null;
    const time = tx.data?.blockTime ?? s.blockTime;
    if (!change || !time) throw new RpcError("malformed_response");
    const outflow: Outflow | null = change.delta < 0n ? { ref: s.signature, at: new Date(time * 1000), slot: BigInt(s.slot), amountMicro: -change.delta } : null;
    return { signature: s.signature, outflow, accounts: change.accounts };
  }
}
