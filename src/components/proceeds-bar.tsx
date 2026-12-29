import { cn } from "@/lib/cn";
import { formatUsd, percent } from "@/lib/money";

type Buckets = { availableMicro: bigint; reservedMicro: bigint; allocatedMicro: bigint; consumedMicro: bigint; feesMicro: bigint; redeployedMicro: bigint };
const PARTS: { key: keyof Buckets; label: string; className: string }[] = [
  { key: "availableMicro", label: "Available", className: "bg-sale" },
  { key: "reservedMicro", label: "Reserved", className: "bg-line-strong" },
  { key: "allocatedMicro", label: "On card", className: "bg-funding" },
  { key: "consumedMicro", label: "Spent", className: "bg-purchase" },
  { key: "feesMicro", label: "Fees", className: "bg-muted-mark" },
  { key: "redeployedMicro", label: "Reused for trades", className: "bg-ink-3" },
];

/** Where one sale's proceeds are now. The parts always add up to the net proceeds. */
export function ProceedsBar({ buckets, total }: { buckets: Buckets; total: bigint }) {
  const parts = PARTS.filter((p) => buckets[p.key] > 0n);
  return (
    <div>
      <div className="flex h-2.5 gap-0.5" aria-hidden>
        {parts.map((p) => (
          <span key={p.key} title={`${p.label}: ${formatUsd(buckets[p.key])}`} className={cn("min-w-1 first:rounded-l-[4px] last:rounded-r-[4px]", p.className)} style={{ flexGrow: Math.max(1, percent(buckets[p.key], total)), flexBasis: 0 }} />
        ))}
      </div>
      <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[13px]">
        {parts.map((p) => (
          <li key={p.key} className="flex items-center gap-1.5">
            <span className={cn("size-2 rounded-[2px]", p.className)} aria-hidden />
            <span className="text-ink-2">{p.label}</span> <span className="font-semibold">{formatUsd(buckets[p.key])}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
