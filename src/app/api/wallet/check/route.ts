import { route } from "@/server/http/route";
import { scopeOf } from "@/server/money-trail/ledger";
import { reconcileWallet } from "@/server/wallet/reconcile";

/** Compares the signed-in wallet's USDC with its recorded sale proceeds now, instead of at the next background check. */
export const POST = route({ limit: { name: "wallet.check", max: 12, windowSeconds: 60 } }, async ({ session }) => {
  const { status, reason } = await reconcileWallet(scopeOf(session), "requested");
  return { status, reason };
});
