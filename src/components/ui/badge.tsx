"use client";
import { BadgeCheck, CircleDashed, CircleHelp, FileText, FlaskConical, Shapes, ShieldCheck, type LucideIcon } from "lucide-react";
import { Popover } from "radix-ui";
import { cn } from "@/lib/cn";
import { ATTRIBUTION, EVIDENCE, type AttributionStatus, type EvidenceStatus } from "@/lib/evidence";
import { STATUS, type Tone } from "@/lib/labels";

const TONE: Record<Tone, string> = {
  good: "bg-good-bg text-good",
  info: "bg-info-bg text-info",
  warn: "bg-warn-bg text-warn",
  bad: "bg-bad-bg text-bad",
  note: "bg-note-bg text-note",
};
const base = "inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[12.5px] font-semibold whitespace-nowrap [&_svg]:size-3.5 [&_svg]:shrink-0";

export function StatusBadge({ status }: { status: string }) {
  const s = STATUS[status] ?? { label: status, tone: "note" as const };
  return <span className={cn(base, TONE[s.tone])}>{s.label}</span>;
}

export function AttributionBadge({ status }: { status: AttributionStatus }) {
  const tone: Record<AttributionStatus, Tone> = { attributed: "good", partial: "info", pending: "warn", unattributed: "note", unable_to_verify: "warn" };
  return <span className={cn(base, TONE[tone[status]])} title={ATTRIBUTION[status].short}>{ATTRIBUTION[status].label}</span>;
}

/** Every evidence status keeps its own icon, so no two can be confused without colour. */
const EVIDENCE_STYLE: Record<EvidenceStatus, { icon: LucideIcon; className: string }> = {
  verified_solana: { icon: ShieldCheck, className: "bg-good-bg text-good" },
  confirmed_vibed: { icon: BadgeCheck, className: "bg-info-bg text-info" },
  reported_vibed: { icon: FileText, className: "bg-surface text-info ring-1 ring-inset ring-info/40" },
  pending: { icon: CircleDashed, className: "bg-warn-bg text-warn" },
  unable_to_verify: { icon: CircleHelp, className: "bg-surface text-warn ring-1 ring-inset ring-warn/40" },
  sandbox_test: { icon: FlaskConical, className: "bg-note-bg text-note" },
  sample: { icon: Shapes, className: "bg-surface text-ink-2 border border-dashed border-line-strong" },
};

/** The badge opens an explanation of where the evidence comes from. */
export function EvidenceBadge({ status, className }: { status: EvidenceStatus; className?: string }) {
  const { icon: Icon, className: tone } = EVIDENCE_STYLE[status];
  const e = EVIDENCE[status];
  return (
    <Popover.Root>
      <Popover.Trigger className={cn(base, tone, "relative after:absolute after:-inset-2", className)} aria-label={`Evidence: ${e.label}. Show what this means`}>
        <Icon aria-hidden /> {e.label}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content sideOffset={6} collisionPadding={16} className="z-50 w-72 rounded-xl border bg-surface p-4 text-sm shadow-float">
          <p className="font-semibold">{e.label}</p>
          <p className="mt-1 text-ink-2">{e.detail}</p>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
