import type { Metadata } from "next";
import { BackLink } from "@/components/back-link";
import { ReceiptStudio } from "@/components/receipt/receipt-studio";
import { PageHeader } from "@/components/ui/panel";
import { scopeOf } from "@/server/money-trail/ledger";
import { loadOr404 } from "@/server/page";
import { getOwnedReceipt } from "@/server/receipts/service";
import { requireSession } from "@/server/session";

export const metadata: Metadata = { title: "Receipt" };

export default async function ReceiptPage({ params }: PageProps<"/receipts/[id]">) {
  const session = await requireSession();
  const r = await loadOr404((await params).id, (id) => getOwnedReceipt(scopeOf(session), id));
  return (
    <>
      <PageHeader back={<BackLink href="/receipts">Receipts</BackLink>} title={`Receipt ${r.number}`} />
      <ReceiptStudio id={r.id} status={r.status} note={r.note} publicUrl={r.publicUrl} privacy={r.privacy} preview={r.preview} />
    </>
  );
}
