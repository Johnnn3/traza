"use client";
import { Copy, Download, ExternalLink, Printer, Share2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { Switch } from "radix-ui";
import { useState } from "react";
import { StatusBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { Notice, Panel, PanelHeader } from "@/components/ui/panel";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";
import type { PrivacyField, Privacy, PublicReceipt } from "@/server/receipts/projection";
import { ReceiptArtifact } from "./receipt-artifact";

const OPTIONS: { field: PrivacyField; label: string; hint: string; sensitive?: boolean }[] = [
  { field: "showMerchant", label: "Merchant name", hint: "Where you spent the money" },
  { field: "showAmounts", label: "Amounts", hint: "Purchase, proceeds and attributed amounts" },
  { field: "showTokenAmount", label: "Token amounts", hint: "How many tokens you sold" },
  { field: "showExactTimes", label: "Exact times", hint: "Otherwise only the date is shown" },
  { field: "showFees", label: "Funding fees", hint: "Only shown together with amounts" },
  { field: "showWalletAddress", label: "Full wallet address", hint: "Lets anyone look up your wallet", sensitive: true },
  { field: "showSignatures", label: "Transaction signatures", hint: "Lets anyone find the sale and your wallet", sensitive: true },
];

type Props = { id: string; status: "draft" | "published" | "unpublished"; note: string | null; publicUrl: string | null; privacy: Privacy; preview: PublicReceipt };

export function ReceiptStudio({ id, status, note, publicUrl, privacy, preview }: Props) {
  const router = useRouter();
  const toast = useToast();
  const [noteText, setNoteText] = useState(note ?? "");
  const [noteError, setNoteError] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const [dialog, setDialog] = useState<"publish" | "unpublish" | PrivacyField | null>(null);
  const live = status === "published";

  const save = async (body: object, key: string) => {
    setSaving(key);
    try {
      await api(`/api/receipts/${id}`, body, "PATCH");
      router.refresh();
      return true;
    } catch (e) {
      if (key === "note") setNoteError(errorMessage(e));
      else toast(errorMessage(e), "bad");
      return false;
    } finally {
      setSaving(null);
    }
  };
  const toggle = (o: (typeof OPTIONS)[number], next: boolean) => (o.sensitive && next ? setDialog(o.field) : void save({ privacy: { [o.field]: next } }, o.field));
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(publicUrl!);
      toast("Link copied");
    } catch {
      toast("Your browser blocked copying. Open the receipt and copy its address.", "bad");
    }
  };
  const share = async () => {
    if (!navigator.share) return copy();
    try {
      await navigator.share({ title: "TRAZA receipt", text: "Every spend has a story.", url: publicUrl! });
    } catch (e) {
      if ((e as Error).name !== "AbortError") await copy();
    }
  };
  const sensitive = OPTIONS.find((o) => o.field === dialog);

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-8 lg:grid-cols-[440px_minmax(0,1fr)]">
      <div>
        <ReceiptArtifact receipt={preview} className="mx-auto" />
        <p className="mt-4 text-center text-sm text-ink-2 print:hidden">This is exactly what visitors {live ? "see" : "will see"}.</p>
      </div>
      <div className="space-y-5 print:hidden">
        <Panel className="p-5">
          <div className="flex items-center justify-between gap-3"><h2 className="font-semibold">{live ? "This receipt is public" : status === "draft" ? "Only you can see this" : "This receipt was taken down"}</h2><StatusBadge status={status} /></div>
          <p className="mt-1 text-sm text-ink-2">{live ? "Anyone with the link can open it. Changes below apply right away." : status === "draft" ? "It's saved as a private draft. Choose what to share, then publish it to get a link." : "The old link no longer works. Publishing again creates a new link."}</p>
          {publicUrl && <p className="mt-3 rounded-control bg-sunken px-3 py-2 font-mono text-[13px] break-all">{publicUrl}</p>}
          <div className="mt-4 flex flex-wrap gap-2">
            {live ? (
              <>
                <Button onClick={share}><Share2 aria-hidden /> Share</Button>
                <Button variant="secondary" onClick={copy}><Copy aria-hidden /> Copy link</Button>
                <Button asChild variant="secondary"><a href={publicUrl!} target="_blank" rel="noreferrer"><ExternalLink aria-hidden /> Open</a></Button>
                <Button variant="danger" onClick={() => setDialog("unpublish")}>Take down</Button>
              </>
            ) : (
              <Button onClick={() => setDialog("publish")}>Publish receipt</Button>
            )}
            <Button asChild variant="secondary"><a href={`/api/receipts/${id}/image`} download={`${preview.number}.png`}><Download aria-hidden /> Download image</a></Button>
            <Button variant="secondary" onClick={() => window.print()}><Printer aria-hidden /> Print or save PDF</Button>
          </div>
        </Panel>

        <Panel>
          <PanelHeader title="What to share" description="Anything turned off is left out of the public data completely, not just hidden on the page." />
          <ul className="divide-y border-t">
            {OPTIONS.map((o) => (
              <li key={o.field}>
                <label className="flex cursor-pointer items-center justify-between gap-4 px-5 py-3">
                  <span><span className="block text-sm font-medium">{o.label}</span><span className="block text-[13px] text-ink-2">{o.hint}</span></span>
                  <Switch.Root
                    checked={privacy[o.field]}
                    disabled={saving !== null || (o.field === "showFees" && !privacy.showAmounts)}
                    onCheckedChange={(next) => toggle(o, next)}
                    className="h-6 w-10.5 shrink-0 rounded-full bg-line-strong p-0.5 transition-colors disabled:opacity-50 data-[state=checked]:bg-sale"
                  >
                    <Switch.Thumb className="block size-5 rounded-full bg-white shadow-raise transition-transform data-[state=checked]:translate-x-4.5" />
                  </Switch.Root>
                </label>
              </li>
            ))}
          </ul>
          <p className="border-t px-5 py-3 text-[13px] text-ink-2">Token names, evidence labels and the environment always appear, so a receipt can&apos;t mislead anyone.</p>
        </Panel>

        <Panel className="p-5">
          <form noValidate onSubmit={async (e) => { e.preventDefault(); setNoteError(null); if (await save({ note: noteText }, "note")) toast("Note saved"); }}>
            <Field label="Note (optional)" maxLength={140} value={noteText} error={noteError} onChange={(e) => { setNoteText(e.target.value); setNoteError(null); }} placeholder="The jacket BONK bought" hint={`${noteText.length} of 140. Shown on the receipt.`} />
            <Button type="submit" variant="secondary" className="mt-3" loading={saving === "note"} disabled={noteText === (note ?? "")}>Save note</Button>
          </form>
        </Panel>
      </div>

      <ConfirmDialog open={dialog === "publish"} onOpenChange={(o) => !o && setDialog(null)} title="Publish this receipt?" confirmLabel="Publish receipt" onConfirm={async () => { await api(`/api/receipts/${id}/publish`); toast("Receipt published"); router.refresh(); }}>
        <p>Anyone with the link will be able to open it. The preview shows everything they&apos;ll see.</p>
        {(privacy.showWalletAddress || privacy.showSignatures) && <Notice tone="warn">You chose to share {privacy.showWalletAddress ? "your full wallet address" : "transaction signatures"}. This can reveal your public wallet activity.</Notice>}
      </ConfirmDialog>
      <ConfirmDialog open={dialog === "unpublish"} onOpenChange={(o) => !o && setDialog(null)} title="Take down this receipt?" confirmLabel="Take down" danger onConfirm={async () => { await api(`/api/receipts/${id}/unpublish`); toast("Receipt taken down"); router.refresh(); }}>
        <p>The link stops working right away and won&apos;t work again, even if you republish.</p>
        <p>Copies that people, search engines or chat apps already saved may still exist. TRAZA can&apos;t remove those.</p>
      </ConfirmDialog>
      <ConfirmDialog open={!!sensitive} onOpenChange={(o) => !o && setDialog(null)} title={sensitive?.field === "showSignatures" ? "Share transaction signatures?" : "Share your full wallet address?"} confirmLabel="Share it" onConfirm={async () => { await api(`/api/receipts/${id}`, { privacy: { [sensitive!.field]: true } }, "PATCH"); router.refresh(); }}>
        <p>{sensitive?.field === "showSignatures" ? "A signature points to the transaction on Solana, which shows your wallet address." : "Solana is public. Anyone with your address can see its balances and full transaction history, and connect them to this purchase."}</p>
        {live && <p>This receipt is public, so the change is visible right away.</p>}
      </ConfirmDialog>
    </div>
  );
}
