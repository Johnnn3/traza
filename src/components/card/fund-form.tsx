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
import { CARD_KIND, PHONE, tidyPhone, type CardKind } from "@/lib/cards";
import type { BalanceCheckStatus, Environment, EvidenceStatus } from "@/lib/evidence";
import { BALANCE_REASON, type BalanceReason } from "@/lib/labels";
import { formatUsd, minBig, parseMicro } from "@/lib/money";
import { SimulatePaymentButton } from "./card-actions";

type Quote = {
  creditMicro: string;
  feeMicro: string;
  /** The part of the fee that is the price of a new card. */
  issueFeeMicro: string;
  feeDescription: string;
  /** How much of credit and fee together can be attributed to sales, from a check of the wallet made for this review. */
  attributedMicro: string;
  balance: { status: BalanceCheckStatus; reason: BalanceReason | null };
};
export type FundingView = {
  id: string;
  status: string;
  requestedMicro: string;
  estimatedFeeMicro: string;
  issueFeeMicro: string | null;
  creditedMicro: string | null;
  actualFeeMicro: string | null;
  failureReason: string | null;
  evidence: EvidenceStatus;
};
const PRESETS = ["25", "50", "100"];
const UNFINISHED = ["awaiting_payment", "reserved", "processing", "unknown"];
/** From Vibed's documentation. Its sandbox has no use for anyone's real number. */
const EXAMPLE_PHONE = "+14155550123";

/** What happened, and what it means for the person's proceeds. */
function outcome(f: FundingView, test: boolean): { title: string; detail: string } {
  switch (f.status) {
    case "confirmed":
      return {
        title: `${formatUsd(f.creditedMicro ?? "0")} added to your card`,
        detail: `The confirmed fee was ${formatUsd(f.actualFeeMicro ?? "0")}${f.issueFeeMicro ? `, and ${formatUsd(f.issueFeeMicro)} of that was for the card itself` : ""}.`,
      };
    case "failed":
    case "cancelled":
      return { title: "The card wasn't funded", detail: `${f.failureReason}${test ? "" : " The reserved sale proceeds are available again."}` };
    case "unresolved":
      return { title: "This didn't reach your card", detail: `${f.failureReason} The card provider has the money. You can't use it until this is resolved, and adding funds again is a separate payment.` };
    case "awaiting_payment": {
      const total = formatUsd(BigInt(f.requestedMicro) + BigInt(f.estimatedFeeMicro));
      return {
        title: "Waiting for payment",
        detail: test
          ? `Outside the Sandbox, you would pay ${total} in USDC now. Nobody pays in a test, so have Vibed's test system pretend that the payment arrived.`
          : `The card provider is waiting for ${total} in USDC. Nothing goes on your card until it arrives.`,
      };
    }
    case "unknown":
      return test
        ? { title: "We're checking what happened", detail: "Vibed's test system hasn't said whether this went through." }
        : { title: "We're checking what happened", detail: "The provider hasn't told us whether this went through. Your proceeds stay reserved until we know, so they can't be used twice. Don't send it again." };
    default:
      return test
        ? { title: "Payment received", detail: "Vibed's test system has the payment and is getting your card ready. A new card can take a minute to switch on. You can leave this page." }
        : { title: "Adding funds", detail: "Your sale proceeds are reserved while the provider confirms. You can leave this page." };
  }
}

/**
 * Adds funds to a card. With `cardKinds`, the person has no card yet, and their
 * first funds buy one of these.
 */
export function FundForm({
  walletUsdc,
  environment,
  cardKinds,
  unfinished,
}: {
  walletUsdc: string | null;
  environment: Environment;
  cardKinds: readonly CardKind[];
  unfinished?: FundingView;
}) {
  const router = useRouter();
  const isDemo = environment === "demo";
  const isTest = environment === "sandbox";
  const [text, setText] = useState("");
  const [kind, setKind] = useState<CardKind | undefined>(cardKinds[0]);
  const [phone, setPhone] = useState(isTest ? EXAMPLE_PHONE : "");
  const [errors, setErrors] = useState<{ amount?: string; phone?: string; form?: string }>({});
  const [busy, setBusy] = useState(false);
  const [quote, setQuote] = useState<Quote | null>(null);
  // One key per review, so a retry after a dropped response can't fund twice.
  const [key, setKey] = useState("");
  const [simulate, setSimulate] = useState<"success" | "fail" | "uncertain">("success");
  const [funding, setFunding] = useState<FundingView | null>(unfinished ?? null);
  const running = !!funding && UNFINISHED.includes(funding.status);
  const newCard = cardKinds.length > 0 ? (kind ?? cardKinds[0]) : undefined;

  useEffect(() => {
    if (!running || !funding) return;
    const timer = setInterval(async () => {
      try {
        const next = (await api<{ funding: FundingView }>(`/api/card/fundings/${funding.id}/sync`)).funding;
        setFunding(next);
        if (!UNFINISHED.includes(next.status)) router.refresh();
      } catch {
        // Keep polling. A failed check says nothing about the funding.
      }
    }, isDemo ? 800 : 3_000);
    return () => clearInterval(timer);
  }, [running, funding, router, isDemo]);

  const fieldErrors = (e: unknown) => {
    const fields = e instanceof ApiError ? e.fields : {};
    return { amount: fields.amount, phone: fields.phone ?? fields["newCard.phone"] };
  };
  const review = async () => {
    const amount = parseMicro(text);
    if (!amount) return setErrors({ amount: text.trim() ? "Enter a valid amount." : "Enter an amount." });
    if (newCard === "standard" && !PHONE.test(tidyPhone(phone))) return setErrors({ phone: `Enter a mobile number with its country code, such as ${EXAMPLE_PHONE}.` });
    setBusy(true);
    setErrors({});
    try {
      const q = (await api<{ quote: Quote }>("/api/card/fundings/quote", { amountMicro: `${amount}`, ...(newCard ? { newCard: { kind: newCard } } : {}) })).quote;
      if (walletUsdc && BigInt(q.creditMicro) + BigInt(q.feeMicro) > BigInt(walletUsdc)) return setErrors({ amount: `You need ${formatUsd(BigInt(q.creditMicro) + BigInt(q.feeMicro))} including the fee, and you have ${formatUsd(walletUsdc)}.` });
      setKey(crypto.randomUUID());
      setQuote(q);
    } catch (e) {
      setErrors({ amount: fieldErrors(e).amount ?? errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };
  const confirm = async () => {
    if (!quote) return;
    setBusy(true);
    setErrors({});
    try {
      const { funding: started } = await api<{ funding: FundingView }>("/api/card/fundings", {
        amountMicro: quote.creditMicro,
        expectedFeeMicro: quote.feeMicro,
        expectedAttributedMicro: quote.attributedMicro,
        idempotencyKey: key,
        ...(newCard ? { newCard: newCard === "standard" ? { kind: newCard, phone } : { kind: newCard } } : {}),
        ...(isDemo ? { simulate } : {}),
      });
      setFunding(started);
      router.refresh();
    } catch (e) {
      const { amount, phone: number } = fieldErrors(e);
      const fee = e instanceof ApiError ? e.fields.feeMicro : undefined;
      if (amount || number) {
        // These are put right on the form.
        setQuote(null);
        setErrors({ amount, phone: number });
      } else {
        // The provider's exact price can differ from its price list. Show it, and let them decide again.
        if (fee) setQuote({ ...quote, feeMicro: fee, issueFeeMicro: (e as ApiError).fields.issueFeeMicro ?? "0", attributedMicro: `${minBig(BigInt(quote.attributedMicro), BigInt(quote.creditMicro) + BigInt(fee))}` });
        setErrors({ form: errorMessage(e) });
      }
    } finally {
      setBusy(false);
    }
  };
  const restart = () => {
    setFunding(null);
    setQuote(null);
    setText("");
    setErrors({});
  };

  if (funding) {
    const ok = funding.status === "confirmed";
    const bad = ["failed", "cancelled", "unresolved"].includes(funding.status);
    const { title, detail } = outcome(funding, isTest);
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
          {isTest && funding.status === "awaiting_payment" && <SimulatePaymentButton id={funding.id} onPaid={setFunding} />}
          <Button asChild variant="secondary"><Link href={`/card/fundings/${funding.id}`}>View details</Link></Button>
          {!running && <Button variant="quiet" onClick={restart}>{ok ? "Add more" : "Start again"}</Button>}
        </div>
      </Panel>
    );
  }

  if (quote) {
    const credit = BigInt(quote.creditMicro);
    const fee = BigInt(quote.feeMicro);
    const issueFee = BigInt(quote.issueFeeMicro);
    const total = credit + fee;
    // The credit is covered before the fee.
    const backed = minBig(BigInt(quote.attributedMicro), credit);
    const confirmed = quote.balance.status === "reconciled";
    return (
      <Panel className="p-5 sm:p-6">
        <h2 className="text-lg font-bold">{newCard ? "Review your card" : "Review card funding"}</h2>
        <p className="mt-1 text-sm text-ink-2">Nothing happens until you confirm.</p>
        <Rows className="mt-4 border-y">
          {newCard && <Row label="Card">{CARD_KIND[newCard].label}{isTest && ", for testing"}</Row>}
          <Row label="Amount you entered">{formatUsd(quote.creditMicro)}</Row>
          {issueFee > 0n && <Row label={<>Card issuance fee<span className="block text-[13px] text-ink-3">Paid once, for the card itself</span></>}>{formatUsd(issueFee)}</Row>}
          <Row label={<>{issueFee > 0n ? "Estimated loading fee" : "Estimated fee"}<span className="block text-[13px] text-ink-3">{quote.feeDescription}</span></>}>{formatUsd(fee - issueFee)}</Row>
          <Row label={isTest ? "Total to pay in the test" : "Total from your wallet"} strong>{formatUsd(total)} USDC</Row>
          <Row label="Estimated card credit" strong>{formatUsd(quote.creditMicro)}</Row>
        </Rows>
        {isTest ? (
          <p className="mt-3 text-sm text-ink-2">These are Vibed&apos;s current prices. In the Sandbox no USDC leaves your wallet, and nothing is attributed to your sales.</p>
        ) : confirmed ? (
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
        {errors.form && <Notice tone="bad" className="mt-4"><span role="alert">{errors.form}</span></Notice>}
        <div className="mt-6 flex justify-end gap-2">
          <Button variant="secondary" disabled={busy} onClick={() => { setQuote(null); setErrors({}); }}>Back</Button>
          <Button loading={busy} onClick={confirm}>{isDemo ? "Confirm demo funding" : isTest ? "Create test payment" : "Confirm funding"}</Button>
        </div>
      </Panel>
    );
  }

  return (
    <Panel className="p-5 sm:p-6">
      <form noValidate onSubmit={(e) => { e.preventDefault(); void review(); }}>
        {newCard && (
          <div className="mb-6 space-y-4">
            <fieldset>
              <legend className="mb-1.5 text-sm font-semibold">Type of card</legend>
              <div className="space-y-2">
                {cardKinds.map((k) => (
                  <label key={k} className="flex cursor-pointer gap-3 rounded-control border border-line-strong px-3.5 py-3 text-sm has-checked:border-ink has-checked:bg-sunken has-focus-visible:outline-2 has-focus-visible:outline-(--focus)">
                    <input type="radio" name="card-kind" className="mt-0.5 size-4 shrink-0 accent-(--primary)" checked={newCard === k} onChange={() => { setKind(k); setErrors({}); }} />
                    <span><span className="block font-semibold">{CARD_KIND[k].label}</span><span className="text-ink-2">{CARD_KIND[k].explain}</span></span>
                  </label>
                ))}
              </div>
            </fieldset>
            {newCard === "standard" && (
              <Field
                label="Mobile number"
                type="tel"
                autoComplete={isTest ? "off" : "tel"}
                value={phone}
                error={errors.phone}
                hint={isTest ? "This is the example from Vibed's documentation. Leave it as it is, since a test doesn't need your own number." : "TRAZA passes it on to the card provider and doesn't keep it."}
                onChange={(e) => { setPhone(e.target.value); setErrors({}); }}
              />
            )}
          </div>
        )}
        <Field
          label={newCard ? "Amount to put on the card" : "Amount to add to your card"}
          inputMode="decimal"
          autoComplete="off"
          placeholder="0.00"
          value={text}
          error={errors.amount}
          suffix="USD"
          className="h-14 text-2xl font-bold"
          hint={isTest ? "You'll see Vibed's fees before you confirm." : `${walletUsdc ? `Your wallet has ${formatUsd(walletUsdc)} in USDC. ` : ""}When you review, TRAZA checks how much can be attributed to your sales.`}
          onChange={(e) => { setText(e.target.value); setErrors({}); }}
        />
        <div className="mt-4 flex gap-2">
          {PRESETS.map((p) => <Button key={p} variant="secondary" size="sm" onClick={() => { setText(p); setErrors({}); }}>${p}</Button>)}
        </div>
        <Button type="submit" size="lg" className="mt-6 w-full" loading={busy}>{newCard ? "Review card" : "Review funding"}</Button>
      </form>
    </Panel>
  );
}
