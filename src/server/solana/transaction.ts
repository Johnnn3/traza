import { z } from "zod";
import { ASSOCIATED_TOKEN_PROGRAM, TOKEN_PROGRAMS } from "./programs";

/* The parts of a `getTransaction` (jsonParsed) result TRAZA relies on. Fields
 * the RPC may leave out stay optional here, and callers must treat a missing
 * one as "can't tell" rather than as zero or empty. */

const tokenBalance = z.object({
  accountIndex: z.number().int().nonnegative(),
  mint: z.string(),
  owner: z.string().optional(),
  uiTokenAmount: z.object({ amount: z.string().regex(/^\d+$/).transform(BigInt) }),
});

const instruction = z.object({
  programId: z.string(),
  parsed: z.unknown().optional(),
  /** Base58 for instructions the RPC couldn't parse. */
  data: z.string().optional().catch(undefined),
  stackHeight: z.number().int().positive().nullish(),
});
export type Instruction = z.output<typeof instruction>;

export const parsedTransaction = z.object({
  slot: z.number().int(),
  blockTime: z.number().int().nullish(),
  transaction: z.object({
    signatures: z.array(z.string()).min(1),
    message: z.object({ accountKeys: z.array(z.object({ pubkey: z.string(), signer: z.boolean() })), instructions: z.array(instruction) }),
  }),
  meta: z
    .object({
      // Null means success, so a missing value must not be read as one.
      err: z.unknown().refine((v) => v !== undefined),
      innerInstructions: z.array(z.object({ index: z.number().int().nonnegative(), instructions: z.array(instruction) })).nullish(),
      // Lamports, one for each of `accountKeys`.
      preBalances: z.array(z.number()).nullish(),
      postBalances: z.array(z.number()).nullish(),
      preTokenBalances: z.array(tokenBalance).nullish(),
      postTokenBalances: z.array(tokenBalance).nullish(),
    })
    .nullable(),
});
export type ParsedTransaction = z.output<typeof parsedTransaction>;

/** One token account as this transaction saw it. A balance is null when the account didn't exist on that side. */
export type TokenAccount = { mint: string; owner: string | null; ownerAfter: string | null; pre: bigint | null; post: bigint | null };

/** Token accounts with recorded balances, by address. Null when the RPC left out a balance list or an owner. */
export function tokenAccounts(tx: ParsedTransaction): Map<string, TokenAccount> | null {
  const { preTokenBalances: pre, postTokenBalances: post } = tx.meta ?? {};
  if (!pre || !post) return null;
  const accounts = new Map<string, TokenAccount>();
  for (const [side, list] of [["pre", pre], ["post", post]] as const) {
    for (const b of list) {
      const pubkey = tx.transaction.message.accountKeys[b.accountIndex]?.pubkey;
      if (!pubkey || !b.owner) return null;
      const account = accounts.get(pubkey) ?? { mint: b.mint, owner: null, ownerAfter: null, pre: null, post: null };
      account[side] = b.uiTokenAmount.amount;
      account[side === "pre" ? "owner" : "ownerAfter"] = b.owner;
      accounts.set(pubkey, account);
    }
  }
  return accounts;
}

/** Net change in what `owner` holds of `mint` across all its accounts, and which accounts those are. Null when the RPC data can't show it. */
export function ownerChange(tx: ParsedTransaction, owner: string, mint: string): { delta: bigint; accounts: string[] } | null {
  const all = tokenAccounts(tx);
  if (!all) return null;
  let delta = 0n;
  const accounts: string[] = [];
  for (const [pubkey, a] of all) {
    if (a.mint !== mint) continue;
    if (a.owner === owner) delta -= a.pre!;
    if (a.ownerAfter === owner) delta += a.post!;
    if (a.owner === owner || a.ownerAfter === owner) accounts.push(pubkey);
  }
  return { delta, accounts };
}

/**
 * How much less SOL `owner` holds afterwards, in lamports. Counts its own
 * balance and its token accounts', so wrapping SOL or paying the deposit for an
 * account of its own changes nothing. Null when the RPC data can't show it.
 */
export function solGivenUp(tx: ParsedTransaction, owner: string): bigint | null {
  const { accountKeys } = tx.transaction.message;
  const { preBalances: pre, postBalances: post } = tx.meta ?? {};
  const tokens = tokenAccounts(tx);
  if (!tokens || pre?.length !== accountKeys.length || post?.length !== accountKeys.length) return null;
  let given = 0n;
  for (const [n, { pubkey }] of accountKeys.entries()) {
    const account = tokens.get(pubkey);
    if (![pubkey, account?.owner, account?.ownerAfter].includes(owner)) continue;
    const [before, after] = [pre[n]!, post[n]!];
    if (!Number.isSafeInteger(before) || !Number.isSafeInteger(after)) return null;
    given += BigInt(before) - BigInt(after);
  }
  return given;
}

const info = <T extends z.ZodRawShape>(shape: T) => z.object(shape);
const digits = z.string().regex(/^\d+$/).transform(BigInt);
const tokenAmount = z.object({ amount: digits });
/** Multisig transfers name the authority differently. */
const authority = { authority: z.string().optional(), multisigAuthority: z.string().optional() };

const tokenInstruction = z.discriminatedUnion("type", [
  z.object({ type: z.literal("transfer"), info: info({ source: z.string(), destination: z.string(), amount: digits, ...authority }) }),
  z.object({ type: z.literal("transferChecked"), info: info({ source: z.string(), destination: z.string(), tokenAmount, ...authority }) }),
  z.object({ type: z.literal("transferCheckedWithFee"), info: info({ source: z.string(), destination: z.string(), tokenAmount, feeAmount: tokenAmount, ...authority }) }),
  z.object({ type: z.enum(["burn", "burnChecked"]), info: info({ account: z.string(), amount: digits.optional(), tokenAmount: tokenAmount.optional(), ...authority }) }),
  z.object({ type: z.enum(["mintTo", "mintToChecked"]), info: info({ account: z.string(), amount: digits.optional(), tokenAmount: tokenAmount.optional() }) }),
  z.object({ type: z.enum(["initializeAccount", "initializeAccount2", "initializeAccount3"]), info: info({ account: z.string(), mint: z.string(), owner: z.string() }) }),
  z.object({ type: z.literal("setAuthority"), info: info({ account: z.string().optional(), authorityType: z.string(), newAuthority: z.string().nullish() }) }),
]);

const associatedCreate = z.object({ type: z.enum(["create", "createIdempotent"]), info: info({ account: z.string(), mint: z.string(), wallet: z.string() }) });

export type TokenEffect =
  | { kind: "move"; from: string | null; to: string | null; sent: bigint; received: bigint; authority: string | null }
  | { kind: "open"; account: string; mint: string; owner: string }
  | { kind: "new_owner"; account: string }
  /** A token instruction this code doesn't interpret. The balance comparison catches it if it moved anything. */
  | { kind: "other" };

/** What a token-program instruction did, or null for any other program. */
export function tokenEffect(i: Instruction): TokenEffect | null {
  if (i.programId === ASSOCIATED_TOKEN_PROGRAM) {
    const create = associatedCreate.safeParse(i.parsed);
    return create.success ? { kind: "open", account: create.data.info.account, mint: create.data.info.mint, owner: create.data.info.wallet } : null;
  }
  if (!TOKEN_PROGRAMS.includes(i.programId)) return null;
  const parsed = tokenInstruction.safeParse(i.parsed);
  if (!parsed.success) return { kind: "other" };
  const p = parsed.data;
  const signer = (a: { authority?: string; multisigAuthority?: string }) => a.authority ?? a.multisigAuthority ?? null;
  switch (p.type) {
    case "transfer":
      return { kind: "move", from: p.info.source, to: p.info.destination, sent: p.info.amount, received: p.info.amount, authority: signer(p.info) };
    case "transferChecked":
    case "transferCheckedWithFee": {
      const sent = p.info.tokenAmount.amount;
      const fee = p.type === "transferCheckedWithFee" ? p.info.feeAmount.amount : 0n;
      return { kind: "move", from: p.info.source, to: p.info.destination, sent, received: sent - fee, authority: signer(p.info) };
    }
    case "burn":
    case "burnChecked":
    case "mintTo":
    case "mintToChecked": {
      const amount = p.info.tokenAmount?.amount ?? p.info.amount;
      if (amount === undefined) return { kind: "other" };
      const burned = p.type === "burn" || p.type === "burnChecked";
      return { kind: "move", from: burned ? p.info.account : null, to: burned ? null : p.info.account, sent: amount, received: amount, authority: "authority" in p.info ? signer(p.info) : null };
    }
    case "initializeAccount":
    case "initializeAccount2":
    case "initializeAccount3":
      return { kind: "open", account: p.info.account, mint: p.info.mint, owner: p.info.owner };
    case "setAuthority":
      return p.info.authorityType === "accountOwner" && p.info.account ? { kind: "new_owner", account: p.info.account } : { kind: "other" };
  }
}
