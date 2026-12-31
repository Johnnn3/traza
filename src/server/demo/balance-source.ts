import { asc, eq } from "drizzle-orm";
import { db, schema } from "../db";
import type { BalanceSource, Outflow, WalletReading } from "../wallet/source";
import { USDC } from "./data";
import { balances } from "./holdings";

const { demoOperations } = schema;

/** USDC a demo operation took out of the wallet, or 0 when it took none or gave it back. */
function takenOut(op: typeof demoOperations.$inferSelect): bigint {
  if (op.outcome === "fail" && op.settled) return 0n;
  const p = op.payload as Record<string, string>;
  if (op.idempotencyKey.startsWith("funding:")) return BigInt(p.credit!) + BigInt(p.fee!);
  if (op.idempotencyKey.startsWith("transfer:") || p.side === "buy") return BigInt(p.usdc!);
  return 0n;
}

/** Reads the demo ledger the way the live source reads Solana. It never touches a network. */
export class DemoBalanceSource implements BalanceSource {
  readonly id = "demo-wallet";
  readonly environment = "demo" as const;

  read({ walletId }: { walletId: string }): Promise<WalletReading> {
    // One snapshot, so the balance and the operations always agree.
    return db().transaction(
      async (tx) => {
        const held = await balances(tx, walletId);
        const operations = await tx.select().from(demoOperations).where(eq(demoOperations.walletId, walletId)).orderBy(asc(demoOperations.submittedAt));
        const outflows = operations.map((op): Outflow => ({ ref: op.ref, at: op.submittedAt, slot: null, amountMicro: takenOut(op) }));
        return { status: "complete", reason: null, balanceMicro: held[USDC] ?? 0n, asOf: new Date(), slot: null, outflows: outflows.filter((o) => o.amountMicro > 0n), cursor: null };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }
}
