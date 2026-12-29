import Link from "next/link";
import { formatUsd } from "@/lib/money";
import type { Funding } from "@/server/money-trail/engine";
import { EvidenceBadge, StatusBadge } from "./ui/badge";
import { Time } from "./ui/time";

export function FundingList({ items }: { items: Funding[] }) {
  if (!items.length) return <p className="px-5 py-10 text-center text-sm text-ink-2">No card funding yet. Loads appear here once you add funds.</p>;
  return (
    <ul className="divide-y">
      {items.map((f) => (
        <li key={f.id} className="relative flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3 hover:bg-sunken/60">
          <div className="min-w-0 flex-1">
            <Link href={`/card/fundings/${f.id}`} className="font-medium after:absolute after:inset-0">{f.creditedMicro !== null ? `${formatUsd(f.creditedMicro)} credited` : `${formatUsd(f.requestedMicro)} requested`}</Link>
            <p className="text-[13px] text-ink-3"><Time at={f.initiatedAt} />{f.returnedMicro > 0n && `, ${formatUsd(f.returnedMicro)} returned`}</p>
          </div>
          <div className="relative flex gap-1.5">{f.status !== "confirmed" && <StatusBadge status={f.status} />}<EvidenceBadge status={f.evidence} /></div>
        </li>
      ))}
    </ul>
  );
}
