"use client";
import { Check, CircleHelp, X } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { EvidenceBadge, StatusBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Notice, Panel, Row, Rows } from "@/components/ui/panel";
import { Segmented } from "@/components/ui/tabs";
import { api, ApiError, errorMessage } from "@/lib/api";
import type { BalanceCheckStatus, EvidenceStatus } from "@/lib/evidence";
import { BALANCE_REASON, type BalanceReason } from "@/lib/labels";
import { formatUsd, minBig, parseMicro } from "@/lib/money";

type Quote = {
  creditMicro: string;
  feeMicro: string;
  feeDescription: string;
  /** How much of credit and fee together can be attributed to sales, from a check of the wallet made for this review. */
  attributedMicro: string;
  balance: { status: BalanceCheckStatus; reason: BalanceReason | null };
};
type Funding = { id: string; status: string; creditedMicro: string | null; actualFeeMicro: string | null; failureReason: string | null; evidence: EvidenceStatus };
const PRESETS = ["25", "50", "100"];

/** What happened, and what it means for the person's proceeds. */
function outcome(f: Funding): { title: string; detail: string } {
  switch (f.status) {
    case "confirmed":
      return { title: `${formatUsd(f.creditedMicro ?? "0")} added to your card`, detail: `The confirmed fee was ${formatUsd(f.actualFeeMicro ?? "0")}.` };
    case "failed":
    case "cancelled":
      return { title: "The card wasn't funded", detail: `${f.failureReason} The reserved sale proceeds are available again.` };
    case "unresolved":
      return { title: "This didn't reach your card", detail: `${f.failureReason} The card provider has the money. You can't use it until this is resolved, and adding funds again is a separate payment.` };
    case "unknown":
      return { title: "We're checking what happened", detail: "The provider hasn't told us whether this went through. Your proceeds stay reserved until we know, so they can't be used twice. Don't send it again." };
    default:
      return { title: "Adding funds", detail: "Your sale proceeds are reserved while the provider confirms. You can leave this page." };
  }
}

export function FundForm({ walletUsdc, isDemo }: { walletUsdc: string | null; isDemo: boolean }) {
  const router = useRouter();
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [quote, setQuote] = useState<Quote | null>(null);
  // One key per review, so a retry after a dropped response can't fund twice.
  const [key, setKey] = useState("");
  const [simulate, setSimulate] = useState<"success" | "fail" | "uncertain">("success");
  const [funding, setFunding] = useState<Funding | null>(null);
  const running = !!funding && ["reserved", "processing", "unknown"].includes(funding.status);

  useEffect(() => {
    if (!running || !funding) return;
    const timer = setInterval(async () => {
      try {
        const next = (await api<{ funding: Funding }>(`/api/card/fundings/${funding.id}/sync`)).funding;
        setFunding(next);
        if (!["reserved", "processing", "unknown"].includes(next.status)) router.refresh();
      } catch {
        // Keep polling. A failed check says nothing about the funding.
      }
    }, 800);
    return () => clearInterval(timer);
  }, [running, funding, router]);

  const review = async () => {
    const amount = parseMicro(text);
    if (!amount) return setError(text.trim() ? "Enter a valid amount." : "Enter an amount.");
    setBusy(true);
    setError(null);
    try {
      const q = (await api<{ quote: Quote }>("/api/card/fundings/quote", { amountMicro: `${amount}` })).quote;
      if (walletUsdc && BigInt(q.creditMicro) + BigInt(q.feeMicro) > BigInt(walletUsdc)) return setError(`You need ${formatUsd(BigInt(q.creditMicro) + BigInt(q.feeMicro))} including the fee, and you have ${formatUsd(walletUsdc)}.`);
      setKey(crypto.randomUUID());
      setQuote(q);
    } catch (e) {
      setError(e instanceof ApiError ? (e.fields.amount ?? e.message) : errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const confirm = async () => {
    if (!quote) return;
    setBusy(true);
    setError(null);
    try {
      setFunding((await api<{ funding: Funding }>("/api/card/fundings", { amountMicro: quote.creditMicro, expectedFeeMicro: quote.feeMicro, expectedAttributedMicro: quote.attributedMicro, idempotencyKey: key, ...(isDemo ? { simulate } : {}) })).funding);
      router.refresh();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const restart = () => {
    setFunding(null);
    setQuote(null);
    setText("");
    setError(null);
  };

  if (funding) {
    const ok = funding.status === "confirmed";
    const bad = ["failed", "cancelled", "unresolved"].includes(funding.status);
    const { title, detail } = outcome(funding);
    return (
      <Panel className="p-6 text-center" aria-live="polite">
        <span className={`mx-auto grid size-12 place-items-center rounded-full ${ok ? "bg-good-bg text-good" : bad ? "bg-bad-bg text-bad" : "animate-pulse bg-warn-bg text-warn"}`}>
          {ok ? <Check aria-hidden /> : bad ? <X aria-hidden /> : <CircleHelp aria-hidden />}
        </span>
        <h2 className="mt-4 text-xl font-bold">{title}</h2>
        <p className="mx-auto mt-1.5 max-w-[44ch] text-sm text-ink-2">{detail}</p>
        <div className="mt-4 flex justify-center gap-2"><StatusBadge status={funding.status} /><EvidenceBadge status={funding.evidence} /></div>
        <div className="mt-6 flex flex-wrap justify-center gap-2">
          {ok && <Button asChild><Link href="/card">Go to card</Link></Button>}
          <Button asChild variant="secondary"><Link href={`/card/fundings/${funding.id}`}>View details</Link></Button>
          {!running && <Button variant="quiet" onClick={restart}>{ok ? "Add more" : "Start again"}</Button>}
        </div>
      </Panel>
    );
  }

  if (quote) {
    const credit = BigInt(quote.creditMicro);
    const total = credit + BigInt(quote.feeMicro);
    // The credit is covered before the fee.
    const backed = minBig(BigInt(quote.attributedMicro), credit);
    const confirmed = quote.balance.status === "reconciled";
    return (
      <Panel className="p-5 sm:p-6">
        <h2 className="text-lg font-bold">Review card funding</h2>
        <p className="mt-1 text-sm text-ink-2">Nothing happens until you confirm.</p>
        <Rows className="mt-4 border-y">
          <Row label="Amount you entered">{formatUsd(quote.creditMicro)}</Row>
          <Row label={<>Estimated fee<span className="block text-[13px] text-ink-3">{quote.feeDescription}</span></>}>{formatUsd(quote.feeMicro)}</Row>
          <Row label="Total from your wallet" strong>{formatUsd(total)} USDC</Row>
          <Row label="Estimated card credit" strong>{formatUsd(quote.creditMicro)}</Row>
        </Rows>
        {confirmed ? (
          <p className="mt-3 text-sm text-ink-2">
            {backed === credit
              ? "All of this credit will be attributed to your earliest available sale proceeds."
              : backed === 0n
                ? "None of this credit will be attributed to your sales. It comes from USDC with no recorded sale."
                : `${formatUsd(backed)} of this credit will be attributed to sale proceeds. The other ${formatUsd(credit - backed)} comes from USDC with no recorded sale.`}
          </p>
        ) : (
          <Notice tone="warn" className="mt-4">
            <strong className="font-semibold">None of this credit will be attributed to your sales.</strong> TRAZA can&apos;t confirm that your wallet still holds the proceeds. {quote.balance.reason && BALANCE_REASON[quote.balance.reason]} You can go back and try again later. If you continue, this can&apos;t be attributed afterwards.
          </Notice>
        )}
        {isDemo && (
          <fieldset className="mt-4 rounded-control border border-dashed border-line-strong p-3">
            <legend className="px-1 text-[13px] font-semibold text-ink-2">Demo outcome</legend>
            <Segmented label="Demo outcome" value={simulate} onChange={setSimulate} options={[{ value: "success", label: "Succeeds" }, { value: "fail", label: "Fails" }, { value: "uncertain", label: "Times out" }]} />
          </fieldset>
        )}
        {error && <Notice tone="bad" className="mt-4"><span role="alert">{error}</span></Notice>}
        <div className="mt-6 flex justify-end gap-2">
          <Button variant="secondary" disabled={busy} onClick={() => { setQuote(null); setError(null); }}>Back</Button>
          <Button loading={busy} onClick={confirm}>{isDemo ? "Confirm demo funding" : "Confirm funding"}</Button>
        </div>
      </Panel>
    );
  }

  return (
    <Panel className="p-5 sm:p-6">
      <form noValidate onSubmit={(e) => { e.preventDefault(); void review(); }}>
        <Field
          label="Amount to add to your card"
          inputMode="decimal"
          autoComplete="off"
          placeholder="0.00"
          value={text}
          error={error}
          suffix="USD"
          className="h-14 text-2xl font-bold"
          hint={`${walletUsdc ? `Your wallet has ${formatUsd(walletUsdc)} in USDC. ` : ""}When you review, TRAZA checks how much can be attributed to your sales.`}
          onChange={(e) => { setText(e.target.value); setError(null); }}
        />
        <div className="mt-4 flex gap-2">
          {PRESETS.map((p) => <Button key={p} variant="secondary" size="sm" onClick={() => { setText(p); setError(null); }}>${p}</Button>)}
        </div>
        <Button type="submit" size="lg" className="mt-6 w-full" loading={busy}>Review funding</Button>
      </form>
    </Panel>
  );
}
