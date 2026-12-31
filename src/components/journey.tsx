import { ArrowRight, Check } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";
import { STEPS, type StepNumber } from "@/lib/journey";
import { Button } from "./ui/button";
import { Panel } from "./ui/panel";

const COLOR = { sale: "var(--sale)", funding: "var(--funding)", purchase: "var(--purchase)", receipt: "var(--ink)", muted: "var(--muted-mark)" };
const state = (n: number, current: StepNumber) => (n < current ? "done" : n === current ? "current" : "to do");

function Marker({ n, current }: { n: number; current: StepNumber }) {
  const color = COLOR[STEPS[n - 1]!.tone];
  const at = state(n, current);
  return (
    <span
      className={cn("grid size-6 shrink-0 place-items-center rounded-full border-2 text-[13px] leading-none font-bold", at === "done" && "text-white dark:text-[#08211b]", at === "to do" && "border-line-strong text-ink-3")}
      style={at === "to do" ? undefined : { borderColor: color, background: at === "done" ? color : undefined }}
      aria-hidden
    >
      {at === "done" ? <Check className="size-3.5" strokeWidth={3} /> : n}
    </span>
  );
}

/**
 * One line on every page of the journey: where you are and what comes next.
 * `hints` says what to do on this very page, in place of a link to it.
 */
export function JourneyStrip({ step, hints = {}, receiptHref }: { step: StepNumber | null; hints?: Partial<Record<StepNumber, string>>; /** The purchase a receipt can be made from, when the page knows it. */ receiptHref?: string }) {
  if (!step) return null;
  const { title, href, action } = step === 4 && receiptHref ? { ...STEPS[3]!, href: receiptHref, action: "Create a receipt" } : STEPS[step - 1]!;
  return (
    <Panel className="mb-6 flex flex-wrap items-center gap-x-5 gap-y-2.5 px-5 py-3.5" aria-label="Your first Money Trail">
      <ol className="flex w-full items-center sm:w-auto">
        {STEPS.map((s, i) => (
          <li key={s.title} className="flex items-center" aria-current={i + 1 === step ? "step" : undefined}>
            {i > 0 && <span className={cn("mx-1 h-0.5 w-4 rounded-full", i < step ? "bg-ink-3" : "bg-line-strong")} aria-hidden />}
            <Marker n={i + 1} current={step} />
            <span className="sr-only">{s.title}: {state(i + 1, step)}</span>
          </li>
        ))}
      </ol>
      <div className="min-w-0 flex-1 text-sm">
        <p><span className="text-ink-2">Step {step} of {STEPS.length}:</span> <span className="inline-block font-semibold">{title}</span></p>
        {hints[step] && <p className="text-[13px] text-ink-2">{hints[step]}</p>}
      </div>
      {!hints[step] && <Button asChild variant="secondary" size="sm"><Link href={href}>{action} <ArrowRight aria-hidden /></Link></Button>}
    </Panel>
  );
}

/** The whole journey, for a dashboard with nothing on it yet. */
export function JourneyPanel({ footer }: { footer?: ReactNode }) {
  return (
    <Panel>
      <div className="px-5 pt-5">
        <h2 className="text-base font-semibold">Your first Money Trail starts with a sale</h2>
        <p className="mt-0.5 text-sm text-ink-2">Four steps take you from selling a token to a receipt for what you spent.</p>
      </div>
      <ol className="grid gap-x-6 px-5 pt-5 pb-1 lg:grid-cols-4">
        {STEPS.map((s, i) => (
          <li key={s.title} className="relative flex gap-3.5 pb-5 lg:flex-col" aria-current={i === 0 ? "step" : undefined}>
            {i < 3 && <span className="absolute top-7 bottom-1 left-[11px] w-0.5 rounded-full bg-line lg:top-[11px] lg:right-[-18px] lg:bottom-auto lg:left-8 lg:h-0.5 lg:w-auto" aria-hidden />}
            <Marker n={i + 1} current={1} />
            <div className="min-w-0">
              <h3 className={cn("font-semibold", i > 0 && "text-ink-2")}>{s.title}</h3>
              <p className="mt-0.5 max-w-[46ch] text-sm text-ink-2">{s.detail}</p>
              {i === 0 && <Button asChild className="mt-3"><Link href={s.href}>{s.action} <ArrowRight aria-hidden /></Link></Button>}
            </div>
          </li>
        ))}
      </ol>
      {footer && <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 border-t px-5 py-4 text-sm text-ink-2">{footer}</div>}
    </Panel>
  );
}
