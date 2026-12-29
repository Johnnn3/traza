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
import type { EvidenceStatus } from "@/lib/evidence";
import { formatUsd, minBig, parseMicro } from "@/lib/money";

type Quote = { creditMicro: string; feeMicro: string; feeDescription: string };
type Funding = { id: string; status: string; creditedMicro: string | null; actualFeeMicro: string | null; failureReason: string | null; evidence: EvidenceStatus };
const PRESETS = ["25", "50", "100"];

export function FundForm({ walletUsdc, available, isDemo }: { walletUsdc: string; available: string; isDemo: boolean }) {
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
      if (BigInt(q.creditMicro) + BigInt(q.feeMicro) > BigInt(walletUsdc)) return setError(`You need ${formatUsd(BigInt(q.creditMicro) + BigInt(q.feeMicro))} including the fee, and you have ${formatUsd(walletUsdc)}.`);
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
      setFunding((await api<{ funding: Funding }>("/api/card/fundings", { amountMicro: quote.creditMicro, expectedFeeMicro: quote.feeMicro, idempotencyKey: key, ...(isDemo ? { simulate } : {}) })).funding);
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
    const failed = funding.status === "failed" || funding.status === "cancelled";
    return (
      <Panel className="p-6 text-center" aria-live="polite">
        <span className={`mx-auto grid size-12 place-items-center rounded-full ${ok ? "bg-good-bg text-good" : failed ? "bg-bad-bg text-bad" : "animate-pulse bg-warn-bg text-warn"}`}>
          {ok ? <Check aria-hidden /> : failed ? <X aria-hidden /> : <CircleHelp aria-hidden />}
        </span>
        <h2 className="mt-4 text-xl font-bold">
          {ok ? `${formatUsd(funding.creditedMicro ?? "0")} added to your card` : failed ? "The card wasn't funded" : funding.status === "unknown" ? "We're checking what happened" : "Adding funds"}
        </h2>
        <p className="mx-auto mt-1.5 max-w-[44ch] text-sm text-ink-2">
          {ok
            ? `The confirmed fee was ${formatUsd(funding.actualFeeMicro ?? "0")}.`
            : failed
              ? `${funding.failureReason} The reserved sale proceeds are available again.`
              : funding.status === "unknown"
                ? "The provider hasn't told us whether this went through. Your proceeds stay reserved until we know, so they can't be used twice. Don't send it again."
                : "Your sale proceeds are reserved while the provider confirms. You can leave this page."}
        </p>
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
    const total = BigInt(quote.creditMicro) + BigInt(quote.feeMicro);
    const backed = minBig(BigInt(available), BigInt(quote.creditMicro));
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
        <p className="mt-3 text-sm text-ink-2">
          {backed === BigInt(quote.creditMicro)
            ? "All of this credit will be attributed to your earliest available sale proceeds."
            : `${formatUsd(backed)} of this credit will be attributed to sale proceeds. The other ${formatUsd(BigInt(quote.creditMicro) - backed)} comes from USDC with no recorded sale.`}
        </p>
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
          hint={`Your wallet has ${formatUsd(walletUsdc)} in USDC. ${formatUsd(available)} of it is attributed to sales.`}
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
