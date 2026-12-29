import { ReceiptText } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { StatusBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState, PageHeader, Panel } from "@/components/ui/panel";
import { Time } from "@/components/ui/time";
import { formatFiat } from "@/lib/money";
import { scopeOf } from "@/server/money-trail/ledger";
import { listReceipts } from "@/server/receipts/service";
import { requireSession } from "@/server/session";

export const metadata: Metadata = { title: "Receipts" };

export default async function ReceiptsPage() {
  const receipts = await listReceipts(scopeOf(await requireSession()));
  return (
    <>
      <PageHeader title="Receipts" description="Proof of what your sales paid for. Receipts stay private until you publish them." />
      {receipts.length === 0 ? (
        <Panel><EmptyState icon={<ReceiptText />} title="No receipts yet" action={<Button asChild><Link href="/trail">Choose a Money Trail</Link></Button>}>Open a Money Trail with an attributed sale, then select Create receipt.</EmptyState></Panel>
      ) : (
        <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {receipts.map((r) => (
            <li key={r.id} className="group relative rounded-panel border bg-surface p-5 shadow-raise hover:border-line-strong">
              <div className="flex items-center justify-between gap-3"><span className="font-mono text-[13px] text-ink-3">{r.number}</span><StatusBadge status={r.status} /></div>
              <h2 className="mt-5 truncate font-semibold"><Link href={`/receipts/${r.id}`} className="after:absolute after:inset-0">{r.purchase.merchant}</Link></h2>
              <p className="text-2xl font-bold tracking-[-0.02em]">{formatFiat(r.purchase.amountMinor, r.purchase.currency)}</p>
              <p className="mt-4 border-t-2 border-dashed pt-3 text-[13px] text-ink-2">{r.status === "published" && r.publishedAt ? <>Published <Time at={r.publishedAt} /></> : <>Created <Time at={r.createdAt} /></>}</p>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
