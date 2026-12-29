"use client";
import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { useToast } from "./toast";

export function CopyButton({ value, label }: { value: string; label: string }) {
  const [done, setDone] = useState(false);
  const toast = useToast();
  const Icon = done ? Check : Copy;
  return (
    <button
      type="button"
      aria-label={`Copy ${label}`}
      className="relative inline-grid size-7 shrink-0 place-items-center rounded-md align-middle text-ink-3 after:absolute after:-inset-1.5 hover:bg-sunken hover:text-ink"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        } catch {
          toast("Your browser blocked copying. Select the text and copy it instead.", "bad");
        }
      }}
    >
      <Icon className="size-3.5" aria-hidden />
    </button>
  );
}

/** A long reference, shortened in the middle, with the full value on hover and on copy. */
export function Reference({ value, label }: { value: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-1">
      <span className="font-mono text-[13px]" title={value}>{value.length > 20 ? `${value.slice(0, 10)}…${value.slice(-6)}` : value}</span>
      <CopyButton value={value} label={label} />
    </span>
  );
}
