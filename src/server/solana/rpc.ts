import { z } from "zod";
import { config } from "../config";

/** Solana mainnet's genesis hash. Live records are only ever checked against this network. */
export const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const TIMEOUT_MS = 10_000;

export type RpcFailure =
  | "not_configured"
  | "wrong_network"
  | "unreachable"
  | "timeout"
  | "rate_limited"
  | "node_behind"
  | "history_unavailable"
  | "too_much_history"
  | "unsupported_version"
  | "malformed_response"
  | "rpc_error";

/** The question couldn't be answered. That is never the same as an answer of "no". */
export class RpcError extends Error {
  constructor(readonly reason: RpcFailure) {
    super(`Solana RPC: ${reason}`);
    this.name = "RpcError";
  }
}

/** Codes from Agave's rpc-client-api custom_error.rs that call for a specific response. */
const REASONS: Record<number, RpcFailure> = {
  [-32001]: "history_unavailable", // BlockCleanedUp
  [-32004]: "node_behind", // BlockNotAvailable
  [-32005]: "node_behind", // NodeUnhealthy
  [-32011]: "history_unavailable", // TransactionHistoryNotAvailable
  [-32014]: "node_behind", // BlockStatusNotAvailableYet
  [-32015]: "unsupported_version", // UnsupportedTransactionVersion
  [-32016]: "node_behind", // MinContextSlotNotReached
};

/** An error answer has no `result` at all. */
const envelope = z.object({ result: z.unknown().optional(), error: z.object({ code: z.number() }).nullish() });

async function call<S extends z.ZodType>(method: string, params: unknown[], schema: S): Promise<z.output<S>> {
  const { solanaRpcUrl } = config();
  if (!solanaRpcUrl) throw new RpcError("not_configured");
  let body: unknown;
  try {
    const res = await fetch(solanaRpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
      cache: "no-store",
      redirect: "error",
    });
    if (res.status === 429) throw new RpcError("rate_limited");
    // Some endpoints send JSON-RPC errors with a 4xx or 5xx status, so read the body before giving up.
    body = await res.json().catch((e: Error) => {
      if (e.name === "TimeoutError") throw e;
      throw new RpcError(res.ok ? "malformed_response" : "rpc_error");
    });
  } catch (e) {
    if (e instanceof RpcError) throw e;
    throw new RpcError((e as Error).name === "TimeoutError" ? "timeout" : "unreachable");
  }
  const parsed = envelope.safeParse(body);
  if (!parsed.success) throw new RpcError("malformed_response");
  if (parsed.data.error) throw new RpcError(REASONS[parsed.data.error.code] ?? "rpc_error");
  const result = schema.safeParse(parsed.data.result);
  if (!result.success) throw new RpcError("malformed_response");
  return result.data;
}

let confirmedMainnet: string | undefined;

/** Refuses an endpoint for another network, such as devnet. Asked once per endpoint. */
export async function assertMainnet() {
  const { solanaRpcUrl } = config();
  if (!solanaRpcUrl) throw new RpcError("not_configured");
  if (confirmedMainnet === solanaRpcUrl) return;
  if ((await call("getGenesisHash", [], z.string())) !== MAINNET_GENESIS) throw new RpcError("wrong_network");
  confirmedMainnet = solanaRpcUrl;
}

type Commitment = "confirmed" | "finalized";

/**
 * The raw transaction, or null when this node doesn't have it at this
 * commitment (which can simply mean the node is behind). Version 1 is the
 * newest transaction format the RPC method can return.
 */
export const getTransaction = (signature: string, commitment: Commitment): Promise<unknown> =>
  call("getTransaction", [signature, { commitment, encoding: "jsonParsed", maxSupportedTransactionVersion: 1 }], z.unknown());

/**
 * What a transaction would do if it ran now, without sending it. Signatures
 * aren't checked and the blockhash is replaced, so it works before signing.
 */
export const simulateTransaction = async (transaction: string): Promise<unknown> =>
  (
    await call(
      "simulateTransaction",
      [transaction, { encoding: "base64", commitment: "confirmed", sigVerify: false, replaceRecentBlockhash: true, innerInstructions: true }],
      z.object({ value: z.unknown() }),
    )
  ).value;

const amount = z.string().regex(/^\d+$/).transform(BigInt);

const tokenAccounts = z.object({
  context: z.object({ slot: z.number().int() }),
  value: z.array(
    z.object({
      pubkey: z.string(),
      account: z.object({
        data: z.object({ parsed: z.object({ info: z.object({ mint: z.string(), owner: z.string(), state: z.string(), tokenAmount: z.object({ amount }) }) }) }),
      }),
    }),
  ),
});

/** Every token account `owner` has for `mint`, as of one slot. */
export async function getTokenAccounts(owner: string, mint: string, minContextSlot: number | undefined) {
  const { context, value } = await call(
    "getTokenAccountsByOwner",
    [owner, { mint }, { encoding: "jsonParsed", commitment: "confirmed", ...(minContextSlot ? { minContextSlot } : {}) }],
    tokenAccounts,
  );
  return {
    slot: context.slot,
    accounts: value.map(({ pubkey, account }) => {
      const { info } = account.data.parsed;
      if (info.owner !== owner || info.mint !== mint) throw new RpcError("malformed_response");
      return { pubkey, frozen: info.state === "frozen", amount: info.tokenAmount.amount };
    }),
  };
}

/** `err` is null for success. A row without it is refused, so a failed transaction is never taken for a good one or the reverse. */
const signatureInfo = z.object({ signature: z.string(), slot: z.number().int(), err: z.unknown().refine((v) => v !== undefined), blockTime: z.number().int().nullish() });
export type SignatureInfo = z.output<typeof signatureInfo>;

/** Transactions that mention an address, newest first, stopping before `until`. */
export const getSignatures = (address: string, options: { limit: number; before?: string; until?: string; minContextSlot: number }): Promise<SignatureInfo[]> =>
  call("getSignaturesForAddress", [address, { ...options, commitment: "confirmed" }], z.array(signatureInfo));

/** Unix time of a block, or null when the node can't say. */
export const getBlockTime = (slot: number) => call("getBlockTime", [slot], z.number().int().nullable());
