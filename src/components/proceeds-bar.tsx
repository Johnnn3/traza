import { cn } from "@/lib/cn";
import type { EvidenceStatus } from "@/lib/evidence";
import { formatUsd, percent } from "@/lib/money";

type Buckets = {
  availableMicro: bigint;
  reservedMicro: bigint;
  allocatedMicro: bigint;
  setAsideMicro: bigint;
  unresolvedMicro: bigint;
  consumedMicro: bigint;
  feesMicro: bigint;
  redeployedMicro: bigint;
  withdrawnMicro: bigint;
  unverifiedMicro?: bigint;
};

/** One sale's buckets. Proceeds TRAZA couldn't verify are never offered as unused, because they can't be attributed. */
export const saleBuckets = <S extends Buckets & { evidence: EvidenceStatus }>(sale: S): Buckets =>
  sale.evidence === "unable_to_verify" ? { ...sale, availableMicro: 0n, unverifiedMicro: sale.availableMicro } : sale;

const PARTS: { key: keyof Buckets; label: string; className: string; meaning: string }[] = [
  { key: "availableMicro", label: "Not used yet", className: "bg-sale", meaning: "Ready to add to your card." },
  { key: "reservedMicro", label: "Reserved", className: "bg-line-strong", meaning: "Held back while money is on its way to your card." },
  { key: "allocatedMicro", label: "On card", className: "bg-funding", meaning: "Added to your card and not spent yet." },
  // Stripes mean TRAZA can't say more: card credit that may be spent, and USDC that went elsewhere.
  { key: "setAsideMicro", label: "Set aside", className: "bg-[repeating-linear-gradient(135deg,var(--funding)_0_2px,transparent_2px_4px)]", meaning: "On your card, but a purchase with no USD figure may have used it." },
  { key: "unresolvedMicro", label: "Unresolved", className: "bg-[repeating-linear-gradient(135deg,var(--bad)_0_2px,transparent_2px_4px)]", meaning: "The card provider received it, but it didn't reach your card. You can't use it until that's resolved." },
  { key: "consumedMicro", label: "Spent", className: "bg-purchase", meaning: "Used for purchases with your card." },
  { key: "feesMicro", label: "Fees", className: "bg-muted-mark", meaning: "Paid when you added funds to your card." },
  { key: "redeployedMicro", label: "Reused for trades", className: "bg-ink-3", meaning: "Used to buy tokens, so it can't go on your card." },
  { key: "withdrawnMicro", label: "Left the wallet", className: "bg-[repeating-linear-gradient(135deg,var(--ink-3)_0_2px,transparent_2px_4px)]", meaning: "Sent somewhere else, so it can't go on your card." },
  { key: "unverifiedMicro", label: "Not verified", className: "border border-ink-3", meaning: "From sales TRAZA couldn't verify, so it's never linked to a purchase." },
];

/** Where sale proceeds are now. The parts always add up to the net proceeds. */
export function ProceedsBar({ buckets, total, explained }: { buckets: Buckets; total: bigint; /** Offers a plain explanation of each part shown. */ explained?: boolean }) {
  const parts = PARTS.map((p) => ({ ...p, value: buckets[p.key] ?? 0n })).filter((p) => p.value > 0n);
  return (
    <div>
      <div className="flex h-2.5 gap-0.5" aria-hidden>
        {parts.map((p) => (
          <span key={p.key} title={`${p.label}: ${formatUsd(p.value)}`} className={cn("min-w-1 first:rounded-l-[4px] last:rounded-r-[4px]", p.className)} style={{ flexGrow: Math.max(1, percent(p.value, total)), flexBasis: 0 }} />
        ))}
      </div>
      <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[13px]">
        {parts.map((p) => (
          <li key={p.key} className="flex items-center gap-1.5">
            <span className={cn("size-2 rounded-[2px]", p.className)} aria-hidden />
            <span className="text-ink-2">{p.label}</span> <span className="font-semibold">{formatUsd(p.value)}</span>
          </li>
        ))}
      </ul>
      {explained && (
        <details className="mt-3 text-[13px]">
          <summary className="w-fit cursor-pointer font-semibold text-ink-2 hover:text-ink">What do these mean?</summary>
          <dl className="mt-2 space-y-1.5">
            {parts.map((p) => <div key={p.key}><dt className="inline font-semibold">{p.label}:</dt> <dd className="inline text-ink-2">{p.meaning}</dd></div>)}
          </dl>
        </details>
      )}
    </div>
  );
}
