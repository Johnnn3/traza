"use client";
import { RefreshCw, Wallet } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import type { BalanceCheckStatus } from "@/lib/evidence";
import { BALANCE_REASON, type BalanceReason } from "@/lib/labels";
import { Button } from "./ui/button";
import { Panel } from "./ui/panel";
import { Time } from "./ui/time";
import { useToast } from "./ui/toast";

type Result = { status: BalanceCheckStatus; reason: BalanceReason | null };
/** Amounts arrive formatted, since this only displays them. */
type Check = Result & { balance: string | null; confirmed: string | null; asOf: string | null };

/**
 * Keeps two different things apart: what the records say is unused, and what
 * the wallet was last seen to hold. Checks again by itself when that is old.
 */
export function WalletStatus({ check, stale }: { check: Check | null; stale: boolean }) {
  const router = useRouter();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const ok = check?.status === "reconciled";

  const run = useCallback(async () => {
    const result = await api<Result>("/api/wallet/check");
    router.refresh();
    return result;
  }, [router]);
  useEffect(() => {
    // The strip already shows when the last check was, so a failed refresh needs no message of its own.
    if (stale) run().catch(() => {});
  }, [stale, run]);

  const checkNow = async () => {
    setBusy(true);
    try {
      const { status } = await run();
      if (status === "reconciled") toast("Wallet balance checked");
      else toast("Your wallet balance couldn't be confirmed", "bad");
    } catch (e) {
      toast(errorMessage(e), "bad");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel className="mb-5 flex flex-wrap items-center gap-x-4 gap-y-3 px-5 py-4" aria-label="Wallet balance check">
      <span className={cn("grid size-9 shrink-0 place-items-center rounded-full", ok ? "bg-sunken text-ink-2" : "bg-warn-bg text-warn")}><Wallet className="size-4.5" aria-hidden /></span>
      <div className="min-w-0 flex-1 basis-60 text-sm">
        {!check ? (
          <p>Your wallet balance hasn&apos;t been compared with your sale proceeds yet.</p>
        ) : ok ? (
          <p>Your wallet holds <span className="font-semibold">{check.balance}</span> in USDC. <span className="font-semibold">{check.confirmed}</span> of it is sale proceeds you haven&apos;t used yet.</p>
        ) : (
          <p><span className="font-semibold">TRAZA can&apos;t confirm your wallet balance.</span> {check.reason && BALANCE_REASON[check.reason]} Until it can, money you add to your card won&apos;t be linked to your sales.</p>
        )}
        {check?.asOf && <p className="mt-0.5 text-[13px] text-ink-3">{ok ? "Balance" : `Last known balance ${check.balance},`} from <Time at={check.asOf} /></p>}
      </div>
      <Button variant="secondary" size="sm" loading={busy} onClick={checkNow}>{!busy && <RefreshCw aria-hidden />} Check now</Button>
    </Panel>
  );
}
