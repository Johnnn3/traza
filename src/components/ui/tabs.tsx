"use client";
import { Tabs as T } from "radix-ui";
import type { ReactNode } from "react";

export function Tabs({ tabs, label }: { label: string; tabs: { value: string; label: string; content: ReactNode }[] }) {
  return (
    <T.Root defaultValue={tabs[0]?.value}>
      <T.List aria-label={label} className="flex gap-1 overflow-x-auto border-b px-3">
        {tabs.map((t) => (
          <T.Trigger
            key={t.value}
            value={t.value}
            className="-mb-px border-b-2 border-transparent px-3 py-3 text-sm font-semibold whitespace-nowrap text-ink-2 hover:text-ink focus-visible:-outline-offset-2 data-[state=active]:border-ink data-[state=active]:text-ink"
          >
            {t.label}
          </T.Trigger>
        ))}
      </T.List>
      {tabs.map((t) => <T.Content key={t.value} value={t.value} className="outline-none">{t.content}</T.Content>)}
    </T.Root>
  );
}

/** A two or three way choice that acts immediately. */
export function Segmented<V extends string>({ value, onChange, options, label }: { value: V; onChange: (v: V) => void; label: string; options: { value: V; label: string }[] }) {
  return (
    <div role="radiogroup" aria-label={label} className="grid auto-cols-fr grid-flow-col gap-1 rounded-[10px] bg-sunken p-1">
      {options.map((o) => (
        <label key={o.value} className="cursor-pointer rounded-[7px] px-3 py-1.5 text-center text-sm font-semibold text-ink-2 has-checked:bg-surface has-checked:text-ink has-checked:shadow-raise has-focus-visible:outline-2 has-focus-visible:outline-offset-1 has-focus-visible:outline-(--focus)">
          <input type="radio" className="sr-only" name={label} checked={value === o.value} onChange={() => onChange(o.value)} />
          {o.label}
        </label>
      ))}
    </div>
  );
}
