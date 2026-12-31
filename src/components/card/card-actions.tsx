"use client";
import { RefreshCw, Snowflake, Sun } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog, Dialog } from "@/components/ui/dialog";
import { Field, inputClass } from "@/components/ui/field";
import { Notice, Panel, PanelHeader } from "@/components/ui/panel";
import { Segmented } from "@/components/ui/tabs";
import { useToast } from "@/components/ui/toast";
import { api, ApiError, errorMessage } from "@/lib/api";
import type { Environment } from "@/lib/evidence";
import { CURRENCY_EXPONENT, formatFiat, formatUnits, formatUsd, parseMicro, parseUnits, unitsToDecimal } from "@/lib/money";
import type { FundingView } from "./fund-form";

export function FreezeButton({ frozen }: { frozen: boolean }) {
  const router = useRouter();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  return (
    <Button
      variant="secondary"
      loading={busy}
      onClick={async () => {
        setBusy(true);
        try {
          await api("/api/card/freeze", { frozen: !frozen });
          toast(frozen ? "Card unfrozen" : "Card frozen");
          router.refresh();
        } catch (e) {
          toast(errorMessage(e), "bad");
        } finally {
          setBusy(false);
        }
      }}
    >
      {!busy && (frozen ? <Sun aria-hidden /> : <Snowflake aria-hidden />)} {frozen ? "Unfreeze card" : "Freeze card"}
    </Button>
  );
}

/** For providers that have to be asked what happened. Asks by itself when the last answer is old. */
export function RefreshCardButton({ stale }: { stale: boolean }) {
  const router = useRouter();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const run = useCallback(async () => {
    await api("/api/card/sync");
    router.refresh();
  }, [router]);
  useEffect(() => {
    // The page says when its figures are from, so a failed refresh needs no message of its own.
    if (stale) run().catch(() => {});
  }, [stale, run]);
  return (
    <Button
      variant="secondary"
      loading={busy}
      onClick={async () => {
        setBusy(true);
        try {
          await run();
          toast("Card checked");
        } catch (e) {
          toast(errorMessage(e), "bad");
        } finally {
          setBusy(false);
        }
      }}
    >
      {!busy && <RefreshCw aria-hidden />} Check now
    </Button>
  );
}

/** Sandbox only. Vibed's sandbox stands in for the shop, and nothing is paid. */
export function SimulateTestPurchase() {
  const router = useRouter();
  const toast = useToast();
  const [merchant, setMerchant] = useState("Test shop");
  const [text, setText] = useState("12.50");
  const [outcome, setOutcome] = useState<"approved" | "declined">("approved");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    const amount = parseUnits(text, 2);
    if (!amount) return setErrors({ amountMinor: "Enter a valid amount." });
    setBusy(true);
    setErrors({});
    try {
      await api("/api/sandbox/purchases", { amountMinor: `${amount}`, merchant, outcome });
      toast(outcome === "approved" ? "Test purchase made" : "Test purchase declined");
      router.refresh();
    } catch (e) {
      setErrors(e instanceof ApiError && Object.keys(e.fields).length ? e.fields : { form: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Panel className="border-dashed border-line-strong">
      <PanelHeader title="Simulate a purchase" description="Sandbox only. Vibed's test system plays the shop, and no payment is made." />
      <form noValidate className="space-y-4 px-5 pb-5" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <Field label="Shop" autoComplete="off" maxLength={40} value={merchant} error={errors.merchant} onChange={(e) => { setMerchant(e.target.value); setErrors({}); }} />
        <Field label="Amount" inputMode="decimal" autoComplete="off" value={text} error={errors.amountMinor ?? errors.amount} suffix="USD" onChange={(e) => { setText(e.target.value); setErrors({}); }} />
        <Segmented label="Outcome" value={outcome} onChange={setOutcome} options={[{ value: "approved", label: "Approved" }, { value: "declined", label: "Declined" }]} />
        {errors.form && <Notice tone="bad"><span role="alert">{errors.form}</span></Notice>}
        <Button type="submit" className="w-full" loading={busy}>Simulate purchase</Button>
      </form>
    </Panel>
  );
}

/** Sandbox only. Vibed's sandbox pretends that the USDC arrived. */
export function SimulatePaymentButton({ id, onPaid }: { id: string; onPaid?: (funding: FundingView) => void }) {
  const router = useRouter();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  return (
    <Button
      loading={busy}
      onClick={async () => {
        setBusy(true);
        try {
          const { funding } = await api<{ funding: FundingView }>(`/api/sandbox/fundings/${id}/pay`);
          onPaid?.(funding);
          router.refresh();
        } catch (e) {
          toast(errorMessage(e), "bad");
        } finally {
          setBusy(false);
        }
      }}
    >
      Simulate payment
    </Button>
  );
}

export type Merchant = { id: string; name: string; category: string; currency: string; suggestedMinor: string };

export function SimulatePurchase({ merchants }: { merchants: Merchant[] }) {
  const router = useRouter();
  const suggested = (m: Merchant) => {
    const exponent = CURRENCY_EXPONENT[m.currency] ?? 2;
    return formatUnits(m.suggestedMinor, exponent, { min: exponent }).replaceAll(",", "");
  };
  const [merchant, setMerchant] = useState(merchants[0]!);
  const [text, setText] = useState(suggested(merchants[0]!));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ purchaseId: string; approved: boolean; reason: string | null; summary: string } | null>(null);

  const submit = async () => {
    const amount = parseUnits(text, CURRENCY_EXPONENT[merchant.currency] ?? 2);
    if (!amount) return setError("Enter a valid amount.");
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ purchaseId: string; approved: boolean; reason: string | null }>("/api/demo/purchases", { merchantId: merchant.id, amountMinor: `${amount}` });
      setResult({ ...r, summary: `${formatFiat(amount, merchant.currency)} at ${merchant.name}` });
      router.refresh();
    } catch (e) {
      setError(e instanceof ApiError ? (e.fields.amount ?? e.message) : errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Panel className="border-dashed border-line-strong">
      <PanelHeader title="Simulate a purchase" description="Demo only. The merchants are made up, and no payment is made." />
      <form noValidate className="space-y-4 px-5 pb-5" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <div>
          <label htmlFor="merchant" className="mb-1.5 block text-sm font-semibold">Merchant</label>
          <select
            id="merchant"
            className={inputClass}
            value={merchant.id}
            onChange={(e) => {
              const m = merchants.find((x) => x.id === e.target.value)!;
              setMerchant(m);
              setText(suggested(m));
              setError(null);
            }}
          >
            {merchants.map((m) => <option key={m.id} value={m.id}>{m.name} ({m.category})</option>)}
          </select>
        </div>
        <Field label="Amount" inputMode="decimal" autoComplete="off" value={text} error={error} onChange={(e) => { setText(e.target.value); setError(null); }} suffix={merchant.currency} />
        <Button type="submit" className="w-full" loading={busy}>Simulate purchase</Button>
      </form>
      <Dialog open={!!result} onOpenChange={(o) => !o && setResult(null)} title={result?.approved ? "Sample purchase approved" : "Sample purchase declined"} description={result?.summary}>
        <p className="text-sm text-ink-2">{result?.approved ? "TRAZA matched it against your card credit and built a Money Trail." : `${result?.reason ?? ""} No card credit was used.`}</p>
        <div className="mt-6 flex justify-end gap-2">
          <Button variant="secondary" onClick={() => setResult(null)}>Close</Button>
          {result?.approved && <Button asChild><Link href={`/card/purchases/${result.purchaseId}`}>View purchase</Link></Button>}
        </div>
      </Dialog>
    </Panel>
  );
}

/** Refund, void or return, all demo-only. The amount is null when the whole thing is undone. */
export function SimulateUndo(props: { kind: "refund"; id: string; leftMinor: string; currency: string } | { kind: "void"; id: string } | { kind: "return"; id: string; leftMicro: string }) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const label = { refund: "Simulate refund", void: "Simulate reversal", return: "Simulate return" }[props.kind];

  if (props.kind === "void") {
    return (
      <>
        <Button variant="secondary" onClick={() => setOpen(true)}>{label}</Button>
        <ConfirmDialog open={open} onOpenChange={setOpen} title="Reverse this sample purchase?" confirmLabel="Reverse purchase" onConfirm={async () => {
          await api(`/api/demo/purchases/${props.id}/reverse`);
          toast("Purchase reversed");
          router.refresh();
        }}>
          <p>Everything not already refunded goes back to the card, and to the sales it was attributed to. The original entries stay in the ledger.</p>
        </ConfirmDialog>
      </>
    );
  }
  const refund = props.kind === "refund";
  const max = refund ? BigInt(props.leftMinor) : BigInt(props.leftMicro);
  const decimals = refund ? (CURRENCY_EXPONENT[props.currency] ?? 2) : 6;
  const unit = refund ? props.currency : "USDC";
  const maxText = refund ? formatFiat(max, props.currency) : formatUsd(max);

  const submit = async () => {
    const amount = refund ? parseUnits(text, decimals) : parseMicro(text);
    if (!amount) return setError("Enter a valid amount.");
    if (amount > max) return setError(`Enter ${maxText} or less.`);
    setBusy(true);
    setError(null);
    try {
      if (refund) await api(`/api/demo/purchases/${props.id}/refund`, { amountMinor: `${amount}` });
      else await api(`/api/demo/fundings/${props.id}/reverse`, { amountMicro: `${amount}` });
      toast(refund ? "Refund recorded" : "Card load returned");
      setOpen(false);
      router.refresh();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Button variant="secondary" onClick={() => { setText(unitsToDecimal(max, decimals)); setError(null); setOpen(true); }}>{label}</Button>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        locked={busy}
        title={refund ? "Simulate a refund" : "Simulate a returned card load"}
        description={refund ? "The refund goes back to the card, and to the exact sales this purchase was attributed to." : "Unspent card credit goes back to your demo wallet, and to the sales it came from. The fee isn't returned."}
      >
        <form noValidate onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <Field label="Amount" inputMode="decimal" value={text} error={error} suffix={unit} hint={`Up to ${maxText}`} onChange={(e) => { setText(e.target.value); setError(null); }} />
          <div className="mt-6 flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setOpen(false)} disabled={busy}>Cancel</Button>
            <Button type="submit" loading={busy}>{refund ? "Record refund" : "Return funds"}</Button>
          </div>
        </form>
      </Dialog>
    </>
  );
}

/** Demo only: plays the provider supplying a USD figure that was missing when the purchase settled. */
export function SimulatePricing({ id }: { id: string }) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="secondary" onClick={() => setOpen(true)}>Simulate USD figure</Button>
      <ConfirmDialog open={open} onOpenChange={setOpen} title="Supply the missing USD figure?" confirmLabel="Supply figure" onConfirm={async () => {
        await api(`/api/demo/purchases/${id}/price`);
        toast("USD figure recorded");
        router.refresh();
      }}>
        <p>This sends the sample exchange rate a card provider might report later. TRAZA then releases the credit it set aside and attributes the purchase as of when it was made.</p>
      </ConfirmDialog>
    </>
  );
}

const DETAILS: Record<Environment, string> = {
  demo: "This sample card has no number, expiry date or security code, because it isn't a real card.",
  sandbox: "This is a test card. It can't pay for anything, and TRAZA doesn't ask Vibed for its number, expiry date or security code.",
  live: "TRAZA doesn't store your full card number, expiry date or security code.",
};
export const CardDetailsNote = ({ environment }: { environment: Environment }) => <Notice>{DETAILS[environment]}</Notice>;
