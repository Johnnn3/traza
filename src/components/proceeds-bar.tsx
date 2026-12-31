import { cn } from "@/lib/cn";
import type { EvidenceStatus } from "@/lib/evidence";
import { formatUsd, percent } from "@/lib/money";

type Buckets = {
  availableMicro: bigint;
  reservedMicro: bigint;
  allocatedMicro: bigint;
  setAsideMicro: bigint;
  consumedMicro: bigint;
  feesMicro: bigint;
  redeployedMicro: bigint;
  withdrawnMicro: bigint;
  unverifiedMicro?: bigint;
};

/** One sale's buckets. Proceeds TRAZA couldn't verify are never offered as unused, because they can't be attributed. */
export const saleBuckets = <S extends Buckets & { evidence: EvidenceStatus }>(sale: S): Buckets =>
  sale.evidence === "unable_to_verify" ? { ...sale, availableMicro: 0n, unverifiedMicro: sale.availableMicro } : sale;

const PARTS: { key: keyof Buckets; label: string; className: string }[] = [
  { key: "availableMicro", label: "Not used yet", className: "bg-sale" },
  { key: "reservedMicro", label: "Reserved", className: "bg-line-strong" },
  { key: "allocatedMicro", label: "On card", className: "bg-funding" },
  // Stripes mean TRAZA can't say more: card credit that may be spent, and USDC that went elsewhere.
  { key: "setAsideMicro", label: "Set aside", className: "bg-[repeating-linear-gradient(135deg,var(--funding)_0_2px,transparent_2px_4px)]" },
  { key: "consumedMicro", label: "Spent", className: "bg-purchase" },
  { key: "feesMicro", label: "Fees", className: "bg-muted-mark" },
  { key: "redeployedMicro", label: "Reused for trades", className: "bg-ink-3" },
  { key: "withdrawnMicro", label: "Left the wallet", className: "bg-[repeating-linear-gradient(135deg,var(--ink-3)_0_2px,transparent_2px_4px)]" },
  { key: "unverifiedMicro", label: "Not verified", className: "border border-ink-3" },
];

/** Where sale proceeds are now. The parts always add up to the net proceeds. */
export function ProceedsBar({ buckets, total }: { buckets: Buckets; total: bigint }) {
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
    </div>
  );
}
