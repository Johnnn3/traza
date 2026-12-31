import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import bs58 from "bs58";
import { USDC_MINT } from "@/server/solana/programs";
import { MAINNET_GENESIS } from "@/server/solana/rpc";

export type RawInstruction = {
  programId: string;
  parsed?: { type: string; info: Record<string, unknown> };
  data?: string;
  accounts?: string[];
  stackHeight?: number | null;
};
export type RawBalance = { accountIndex: number; mint: string; owner?: string; uiTokenAmount: { amount: string; decimals?: number } };
export type RawTransaction = {
  slot: number;
  blockTime: number | null;
  version: number | "legacy";
  transaction: { signatures: string[]; message: { accountKeys: { pubkey: string; signer: boolean }[]; instructions: RawInstruction[] } };
  meta: {
    err?: unknown;
    innerInstructions?: { index: number; instructions: RawInstruction[] }[] | null;
    preBalances?: number[] | null;
    postBalances?: number[] | null;
    preTokenBalances?: RawBalance[];
    postTokenBalances?: RawBalance[];
  } | null;
};
export type Fixture = { about: string; wallet: string; mint: string | null; result: RawTransaction };

/**
 * Transactions with the structure of ones sampled from Solana mainnet, with
 * every address and signature replaced. Parsed afresh each time, so a test can
 * change its copy.
 */
export const fixture = (name: string) => JSON.parse(readFileSync(`tests/fixtures/solana/${name}.json`, "utf8")) as Fixture;

const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const newAddress = () => bs58.encode(randomBytes(32));
export const newSignature = () => bs58.encode(randomBytes(64));
export const transferOf = (t: { source: string; destination: string; authority: string; amount: bigint; mint?: string }, stackHeight: number | null = null): RawInstruction => ({
  programId: TOKEN_PROGRAM,
  parsed: { type: "transferChecked", info: { source: t.source, destination: t.destination, authority: t.authority, mint: t.mint ?? USDC_MINT, tokenAmount: { amount: `${t.amount}`, decimals: 6 } } },
  stackHeight,
});

type TokenAccount = { owner: string; mint: string; amount: bigint; frozen: boolean };
type Listed = { signature: string; slot: number; err: unknown; blockTime: number };
type Answer = { result?: unknown; error?: { code: number; message: string } };

/** Enough of a Solana node to answer the calls TRAZA makes, over a chain the test writes. */
export class FakeChain {
  slot = 500_000_000;
  accounts = new Map<string, TokenAccount>();
  transactions = new Map<string, RawTransaction>();
  /** Transactions that mention an address, oldest first. */
  history = new Map<string, Listed[]>();
  calls: { method: string; params: unknown[] }[] = [];
  /** Replaces the answer for one method. Returning undefined falls through to the normal one. */
  override: (method: string, params: unknown[]) => Response | Answer | Error | undefined = () => undefined;
  /** How far behind the present the node's newest block is. */
  lagSeconds = 0;
  /** What a base64 transaction would do. */
  simulate: (transaction: string) => unknown = () => { throw new Error("This test didn't expect a simulation"); };

  readonly fetch = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const { method, params } = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
    this.calls.push({ method, params });
    const special = this.override(method, params);
    if (special instanceof Error) throw special;
    if (special instanceof Response) return special;
    return Response.json({ jsonrpc: "2.0", id: 1, ...(special ?? this.answer(method, params)) });
  };

  private answer(method: string, params: unknown[]): Answer {
    const target = params[0] as string;
    // The options always come last.
    const options = (params.at(-1) ?? {}) as Record<string, unknown>;
    if (Number(options.minContextSlot ?? 0) > this.slot) return { error: { code: -32016, message: "Minimum context slot has not been reached" } };
    switch (method) {
      case "getGenesisHash":
        return { result: MAINNET_GENESIS };
      case "getTransaction":
        return { result: this.transactions.get(target) ?? null };
      case "simulateTransaction":
        return { result: { context: { slot: this.slot }, value: this.simulate(target) } };
      case "getBlockTime":
        return { result: Math.floor(Date.now() / 1000) - this.lagSeconds };
      case "getTokenAccountsByOwner": {
        const { mint } = params[1] as { mint: string };
        const value = [...this.accounts]
          .filter(([, a]) => a.owner === target && a.mint === mint)
          .map(([pubkey, a]) => ({ pubkey, account: { data: { parsed: { info: { mint, owner: a.owner, state: a.frozen ? "frozen" : "initialized", tokenAmount: { amount: `${a.amount}` } } } } } }));
        return { result: { context: { slot: this.slot }, value } };
      }
      case "getSignaturesForAddress": {
        const newest = [...(this.history.get(target) ?? [])].reverse();
        const from = options.before ? newest.findIndex((s) => s.signature === options.before) + 1 : 0;
        const until = options.until ? newest.findIndex((s) => s.signature === options.until) : -1;
        return { result: newest.slice(from, until === -1 ? undefined : until).slice(0, Number(options.limit)) };
      }
    }
    throw new Error(`FakeChain has no answer for ${method}`);
  }

  open(owner: string, amount = 0n, mint = USDC_MINT) {
    const pubkey = newAddress();
    this.accounts.set(pubkey, { owner, mint, amount, frozen: false });
    return pubkey;
  }

  /** Puts a transaction on the chain now, lists it under each address and returns its signature. */
  add(tx: RawTransaction, addresses: string[], at = new Date()) {
    this.slot += 10;
    tx.slot = this.slot;
    tx.blockTime = Math.floor(at.getTime() / 1000);
    const signature = tx.transaction.signatures[0]!;
    this.transactions.set(signature, tx);
    for (const a of addresses) this.history.set(a, [...(this.history.get(a) ?? []), { signature, slot: tx.slot, err: tx.meta?.err ?? null, blockTime: tx.blockTime }]);
    return signature;
  }

  /** Moves USDC between two token accounts and records the transaction. */
  transfer(source: string, destination: string, amount: bigint, at?: Date) {
    const [from, to] = [this.accounts.get(source)!, this.accounts.get(destination)!];
    const keys = [from.owner, source, destination];
    const balances = (): RawBalance[] => [source, destination].map((k) => ({ accountIndex: keys.indexOf(k), mint: USDC_MINT, owner: this.accounts.get(k)!.owner, uiTokenAmount: { amount: `${this.accounts.get(k)!.amount}`, decimals: 6 } }));
    const preTokenBalances = balances();
    from.amount -= amount;
    to.amount += amount;
    return this.add(
      {
        slot: 0,
        blockTime: 0,
        version: 0,
        transaction: {
          signatures: [newSignature()],
          message: { accountKeys: keys.map((pubkey, i) => ({ pubkey, signer: i === 0 })), instructions: [transferOf({ source, destination, authority: from.owner, amount })] },
        },
        meta: { err: null, innerInstructions: [], preTokenBalances, postTokenBalances: balances() },
      },
      keys,
      at,
    );
  }
}
