import bs58 from "bs58";
import { z } from "zod";
import { signedBy } from "../solana/keys";
import { ASSOCIATED_TOKEN_PROGRAM, swapVenue, TOKEN_PROGRAMS, WRAPPED_SOL_MINT } from "../solana/programs";
import { assertMainnet, RpcError, simulateTransaction } from "../solana/rpc";
import { ownerChange, parsedTransaction } from "../solana/transaction";
import { decodeTransaction, encodeTransaction, WireError, type WireInstruction, type WireTransaction } from "../solana/wire";
import { evaluateSale, isInconclusive } from "../verification/solana";
import type { TradeOrder } from "./provider";

/* What TRAZA lets a wallet sign, and what it accepts back.
 *
 * A provider builds the transaction, so its word isn't enough. Before the user
 * sees it, every instruction has to be one a sale needs, the wallet has to be
 * the only party left to sign, and a simulation on TRAZA's own Solana
 * connection has to end in the sale the user asked for. TRAZA then keeps the
 * message, and a signature counts only if it covers that message exactly.
 *
 * The simulation shows what would happen now. Between signing and landing, the
 * minimum is enforced by the swap program and not by TRAZA. */

/** A transaction TRAZA won't show to a wallet, or won't send on. The reason is for operators, not for display. */
export class RefusedTransaction extends Error {
  constructor(
    readonly reason: string,
    /** The program an unexpected instruction calls. */
    readonly program: string | null = null,
  ) {
    super(`Transaction refused: ${reason}`);
    this.name = "RefusedTransaction";
  }
}

const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";
/** Phantom and other wallets can add this program's read-only checks to a transaction before signing it. */
const LIGHTHOUSE_PROGRAM = "L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95";
/** 0.02 SOL. The most a sale may cost the wallet in network fees and rent for the token accounts it opens. */
const MAX_COST_LAMPORTS = 20_000_000n;

/**
 * Token instructions a swap uses. Anything else is refused, because an approval
 * or a change of owner would outlast the trade without moving a balance.
 */
const SWAP_TOKEN_STEPS = new Set([
  ...["transfer", "transferChecked", "transferCheckedWithFee", "burn", "burnChecked", "mintTo", "mintToChecked"],
  ...["getAccountDataSize", "initializeImmutableOwner", "initializeAccount", "initializeAccount2", "initializeAccount3", "syncNative", "closeAccount"],
]);

function read(transaction: string): WireTransaction {
  try {
    return decodeTransaction(transaction);
  } catch (error) {
    if (error instanceof WireError) throw new RefusedTransaction("unreadable");
    throw error;
  }
}

/** Throws RefusedTransaction unless signing this would sell what the user ordered, and nothing more. Throws RpcError when Solana can't say. */
export async function checkPrepared(transaction: string, order: TradeOrder, minUsdcMicro: bigint | null) {
  // A purchase needs rules of its own. Until it has them, a wallet isn't asked to sign one.
  if (order.side !== "sell") throw new RefusedTransaction("side_not_supported");
  if (minUsdcMicro === null) throw new RefusedTransaction("no_minimum");
  const tx = read(transaction);
  checkSigners(tx, order.walletAddress);
  checkInstructions(tx, order);
  await checkOutcome(tx, transaction, order, minUsdcMicro);
}

/** The wallet pays the fee, and its signature is the only one missing. */
function checkSigners(tx: WireTransaction, wallet: string) {
  if (tx.signers[0] !== wallet) throw new RefusedTransaction("wallet_is_not_fee_payer");
  const complete = tx.signers.slice(1).every((signer, n) => signedBy(signer, tx.message, tx.signatures[n + 1]!));
  if (!complete) throw new RefusedTransaction("someone_else_must_sign");
}

/** An account named through a lookup table reads as null here, so it never passes for the wallet or its accounts. */
function checkInstructions(tx: WireTransaction, { walletAddress: wallet, mint, tokenAmount }: TradeOrder) {
  // Create or CreateIdempotent, paid by the wallet and for the wallet.
  const opensOwnAccount = ({ programId, accounts, data }: WireInstruction) =>
    programId === ASSOCIATED_TOKEN_PROGRAM && data.length <= 1 && (data[0] ?? 0) <= 1 && accounts[0] === wallet && accounts[2] === wallet;
  // The program refuses any address but the wallet's own, so an account it opens here is safe to wrap SOL in.
  const ownWrappedSol = new Set<string>();
  for (const i of tx.instructions) if (opensOwnAccount(i) && i.accounts[1] && i.accounts[3] === WRAPPED_SOL_MINT) ownWrappedSol.add(i.accounts[1]);

  const expected = (i: WireInstruction) => {
    const [first, second] = i.accounts;
    const bytes = Buffer.from(i.data);
    switch (i.programId) {
      case COMPUTE_BUDGET_PROGRAM:
        return true; // Its fees are part of the cost checked by checkOutcome.
      case ASSOCIATED_TOKEN_PROGRAM:
        return opensOwnAccount(i);
      case SYSTEM_PROGRAM: {
        const isTransfer = bytes.length === 12 && bytes.readUInt32LE(0) === 2;
        return mint === WRAPPED_SOL_MINT && isTransfer && first === wallet && ownWrappedSol.has(second ?? "") && bytes.readBigUInt64LE(4) <= tokenAmount;
      }
      case TOKEN_PROGRAMS[0]: {
        const [syncNative, closeAccount] = [bytes.equals(Buffer.of(17)), bytes.equals(Buffer.of(9))];
        return ownWrappedSol.has(first ?? "") && (syncNative || (closeAccount && second === wallet));
      }
      default:
        return swapVenue(i.programId, bs58.encode(i.data)) !== null;
    }
  };
  for (const i of tx.instructions) if (!expected(i)) throw new RefusedTransaction("unexpected_instruction", i.programId);
}

const simulated = z.object({
  // Null means it would succeed, so a missing value must not be read as one.
  err: z.unknown().refine((v) => v !== undefined),
  preBalances: z.array(z.number()).min(1).nullish(),
  postBalances: z.array(z.number()).min(1).nullish(),
  preTokenBalances: z.unknown(),
  postTokenBalances: z.unknown(),
  innerInstructions: z.unknown(),
  loadedAddresses: z.object({ writable: z.array(z.string()), readonly: z.array(z.string()) }).nullish(),
});

/** Holds the simulated result to the same rules as a finished sale, then to the user's own terms. */
async function checkOutcome(tx: WireTransaction, transaction: string, order: TradeOrder, minUsdcMicro: bigint) {
  await assertMainnet();
  const simulation = simulated.safeParse(await simulateTransaction(transaction));
  if (!simulation.success) throw new RpcError("malformed_response");
  const { err, preBalances, postBalances, loadedAddresses, ...meta } = simulation.data;
  if (err !== null) throw new RefusedTransaction("would_fail");
  if (!preBalances || !postBalances) throw new RpcError("malformed_response");

  // The shape of a `getTransaction` answer, with a placeholder for the signature that doesn't exist yet.
  const signature = "simulated";
  const asTransaction = {
    slot: 0,
    blockTime: Math.floor(Date.now() / 1000),
    transaction: {
      signatures: [signature],
      message: {
        accountKeys: [...tx.keys, ...(loadedAddresses?.writable ?? []), ...(loadedAddresses?.readonly ?? [])].map((pubkey, n) => ({ pubkey, signer: n < tx.signers.length })),
        instructions: tx.instructions.map((i) => ({ programId: i.programId, data: bs58.encode(i.data) })),
      },
    },
    meta: { err, preBalances, postBalances, ...meta },
  };
  const { walletAddress: wallet, mint } = order;
  const sale = evaluateSale(asTransaction, { signature, wallet, mint, orderedAmount: order.tokenAmount, notBefore: new Date(0) });
  if (isInconclusive(sale)) throw new RpcError("malformed_response");
  if (sale.outcome !== "verified") throw new RefusedTransaction(sale.reason);
  if (sale.netUsdcMicro < minUsdcMicro) throw new RefusedTransaction("below_minimum");

  const result = parsedTransaction.parse(asTransaction);
  for (const { programId, parsed } of result.meta!.innerInstructions!.flatMap((g) => g.instructions)) {
    const type = z.object({ type: z.string() }).safeParse(parsed).data?.type;
    if (TOKEN_PROGRAMS.includes(programId) && !SWAP_TOKEN_STEPS.has(type ?? "")) throw new RefusedTransaction("unexpected_token_instruction");
  }
  // SOL and wrapped SOL count together, so neither can leave unnoticed.
  const solSpent = BigInt(preBalances[0]!) - BigInt(postBalances[0]!) - ownerChange(result, wallet, WRAPPED_SOL_MINT)!.delta;
  if (solSpent - (mint === WRAPPED_SOL_MINT ? sale.tokenAmount : 0n) > MAX_COST_LAMPORTS) throw new RefusedTransaction("costs_too_much_sol");
}

/**
 * Compares what came back from the wallet with the message TRAZA kept. Returns
 * TRAZA's own copy carrying the wallet's signature, so nothing else from the
 * browser is ever sent on, and the signature the transaction will have on Solana.
 */
export function acceptSigned(prepared: string, returned: string, wallet: string): { transaction: string; signature: string } {
  const [ours, theirs] = [read(prepared), read(returned)];
  if (!sameBytes(ours.message, theirs.message)) throw new RefusedTransaction(onlyChecksAdded(ours, theirs) ? "wallet_added_checks" : "changed");
  const signature = theirs.signatures[0]!;
  if (!signedBy(wallet, ours.message, signature)) throw new RefusedTransaction("bad_signature");
  return { transaction: encodeTransaction(ours, ours.signatures.with(0, signature)), signature: bs58.encode(signature) };
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => Buffer.compare(a, b) === 0;

/** Whether the wallet's own safety checks are the only difference. Still refused, but the user deserves the real reason. */
function onlyChecksAdded(ours: WireTransaction, theirs: WireTransaction) {
  const added = theirs.instructions.slice(ours.instructions.length);
  const kept = ours.instructions.every((i, n) => {
    const same = theirs.instructions[n];
    return same?.programId === i.programId && same.accounts.join() === i.accounts.join() && sameBytes(same.data, i.data);
  });
  return kept && added.length > 0 && added.every((i) => i.programId === LIGHTHOUSE_PROGRAM);
}
