import bs58 from "bs58";

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const WRAPPED_SOL_MINT = "So11111111111111111111111111111111111111112";
export const TOKEN_PROGRAMS: readonly string[] = [
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", // SPL Token
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", // Token-2022
];
export const ASSOCIATED_TOKEN_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";

/**
 * Instructions known to swap one token for another. Being in this list isn't
 * proof of a sale: the verifier still has to see the sold token leave the
 * wallet and USDC arrive inside the instruction. Being absent means a
 * transaction can't be verified, so add a venue only from its own published
 * program ID and instruction names.
 *
 * Anchor programs are identified by the first 8 bytes of
 * sha256("global:<instruction>"), older ones by a one-byte tag.
 */
const SWAPS: Record<string, { venue: string; codes: Record<string, string> }> = {
  JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4: {
    venue: "Jupiter",
    codes: {
      e517cb977ae3ad2a: "route",
      bb64facc31c4af14: "route_v2",
      a0752c34dc4d5140: "route_with_attestation",
      "96564774a75d0e68": "route_with_token_ledger",
      d033ef977b2bed5c: "exact_out_route",
      c1209b3341d69c81: "shared_accounts_route",
      d19853937cfed8e9: "shared_accounts_route_v2",
      "252ef97ec9a238ca": "shared_accounts_route_with_attestation",
      b0d169a89a7d453e: "shared_accounts_exact_out_route",
    },
  },
  "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8": { venue: "Raydium AMM v4", codes: { "09": "swap_base_in", "0b": "swap_base_out", "10": "swap_base_in_v2", "11": "swap_base_out_v2" } },
  CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C: { venue: "Raydium CPMM", codes: { "8fbe5adac41e33de": "swap_base_input", "37d96256a34ab4ad": "swap_base_output" } },
  CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK: {
    venue: "Raydium CLMM",
    codes: { f8c69e91e17587c8: "swap", "2b04ed0b1ac91e62": "swap_v2", "457d73daf5baf2c4": "swap_router_base_in" },
  },
  whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc: {
    venue: "Orca Whirlpools",
    codes: { f8c69e91e17587c8: "swap", "2b04ed0b1ac91e62": "swap_v2", c360ed6c44a2dbe6: "two_hop_swap", ba8fd11dfe02c275: "two_hop_swap_v2" },
  },
  LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo: {
    venue: "Meteora DLMM",
    codes: {
      f8c69e91e17587c8: "swap",
      "414b3f4ceb5b5b88": "swap2",
      fa49652126cf4bb8: "swap_exact_out",
      "2bd7f784893cf351": "swap_exact_out2",
      "38ade6d0ade49ccd": "swap_with_price_impact",
      "4a62c0d6b1334b33": "swap_with_price_impact2",
    },
  },
  cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG: { venue: "Meteora DAMM v2", codes: { f8c69e91e17587c8: "swap", "414b3f4ceb5b5b88": "swap2" } },
  Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB: { venue: "Meteora DAMM v1", codes: { f8c69e91e17587c8: "swap" } },
};

/** The venue's name when an instruction is a recognised swap, otherwise null. */
export function swapVenue(programId: string, data: string | undefined): string | null {
  const program = SWAPS[programId];
  if (!program || !data) return null;
  let bytes: Uint8Array;
  try {
    bytes = bs58.decode(data);
  } catch {
    return null;
  }
  const hex = (length: number) => Buffer.from(bytes.subarray(0, length)).toString("hex");
  return hex(8) in program.codes || hex(1) in program.codes ? program.venue : null;
}
