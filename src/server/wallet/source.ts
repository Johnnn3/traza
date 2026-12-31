import type { Environment } from "@/lib/evidence";
import type { BalanceReason } from "@/lib/labels";

/** USDC that left the wallet in one transaction, net of any that arrived in the same one. */
export type Outflow = {
  /** Identifies the movement for good: a transaction signature, or the demo ledger's reference. */
  ref: string;
  at: Date;
  slot: bigint | null;
  amountMicro: bigint;
};

export type WalletReading =
  | {
      /** `incomplete` means the outflows listed are real, but there may be more. */
      status: "complete" | "incomplete";
      reason: BalanceReason | null;
      balanceMicro: bigint;
      /** When the source says the balance was true, by its own clock. */
      asOf: Date;
      slot: bigint | null;
      /** Oldest first. Repeating one that was reported before is harmless. */
      outflows: Outflow[];
      /** Saved and handed back on the next read. Only the source looks inside. */
      cursor: object | null;
    }
  | { status: "unavailable"; reason: BalanceReason };

/**
 * Reads what a wallet really holds. The balance and the outflows have to
 * describe the same moment: an outflow that is missing from the list but
 * already gone from the balance shows up as a shortfall, and the reverse would
 * go unnoticed until the next check.
 */
export interface BalanceSource {
  readonly id: string;
  readonly environment: Environment;
  read(input: { walletId: string; address: string; cursor: object | null }): Promise<WalletReading>;
}
