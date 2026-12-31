import { ArrowDownLeft, ArrowUpRight, CreditCard, RotateCcw, ShoppingBag, Undo2, type LucideIcon } from "lucide-react";
import Link from "next/link";
import { cn } from "@/lib/cn";
import { formatFiat, formatUsd } from "@/lib/money";
import type { Activity } from "@/server/money-trail/queries";
import { EvidenceBadge, StatusBadge } from "./ui/badge";
import { Time } from "./ui/time";

const ICON: Record<Activity["kind"], [LucideIcon, string]> = {
  sale: [ArrowDownLeft, "text-sale"],
  buy: [ArrowUpRight, "text-ink-2"],
  funding: [CreditCard, "text-funding"],
  purchase: [ShoppingBag, "text-purchase"],
  refund: [RotateCcw, "text-ink-2"],
  reversal: [Undo2, "text-ink-2"],
};
const QUIET = new Set(["finalized", "confirmed", "completed"]);

export function ActivityList({ items }: { items: Activity[] }) {
  return (
    <ul className="divide-y border-t">
      {items.map((a) => {
        const [Icon, color] = ICON[a.kind];
        const main = a.usdMicro !== null ? formatUsd(a.usdMicro) : a.original ? formatFiat(a.original.minor, a.original.currency) : "Amount unknown";
        const sub = a.original && a.original.currency !== "USD" ? (a.usdMicro !== null ? formatFiat(a.original.minor, a.original.currency) : "No USD figure") : null;
        const settled = QUIET.has(a.status) && !(a.kind === "sale" && a.status === "confirmed");
        return (
          <li key={a.id} className="relative flex items-center gap-3.5 px-5 py-3 hover:bg-sunken/60">
            <span className={cn("grid size-9 shrink-0 place-items-center rounded-full bg-sunken", color)}><Icon className="size-4.5" aria-hidden /></span>
            <div className="min-w-0 flex-1">
              <Link href={a.href} className="block font-medium break-words after:absolute after:inset-0 sm:truncate">{a.title}</Link>
              <p className="text-[13px] text-ink-3"><Time at={a.at} /></p>
              <div className="relative mt-1 flex w-fit gap-1.5 sm:hidden">{!settled && <StatusBadge status={a.status} />}<EvidenceBadge status={a.evidence} /></div>
            </div>
            <div className="relative hidden gap-1.5 sm:flex">{!settled && <StatusBadge status={a.status} />}<EvidenceBadge status={a.evidence} /></div>
            <div className="w-24 shrink-0 text-right sm:w-28">
              <p className={cn("font-semibold", (a.status === "failed" || a.status === "declined" || a.status === "cancelled") && "text-ink-3 line-through")}>{a.direction === "in" ? "+" : a.direction === "out" ? "−" : ""}{main}</p>
              {sub && <p className="text-[13px] text-ink-3">{sub}</p>}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
