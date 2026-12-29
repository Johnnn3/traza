"use client";
import Link from "next/link";
import { useId, useMemo, useState } from "react";
import { cn } from "@/lib/cn";
import { layoutFlow, ribbonPath, type FlowColumn, type FlowLink, type Tone } from "@/lib/flow";

const COLOR: Record<Tone, string> = { sale: "var(--sale)", funding: "var(--funding)", purchase: "var(--purchase)", muted: "var(--muted-mark)" };

/** Horizontal trail: ribbon thickness is proportional to USDC. Scrolls sideways on narrow screens. */
export function FlowChart({ columns, links, height = 300, label }: { columns: FlowColumn[]; links: FlowLink[]; height?: number; label: string }) {
  const id = useId();
  const [active, setActive] = useState<string | null>(null);
  const tallest = Math.max(...columns.map((c) => c.nodes.length));
  const length = Math.max(height, tallest * 58);
  const { placed, ribbons } = useMemo(() => layoutFlow(columns, links, { length, gap: 10, min: 46 }), [columns, links, length]);
  const touches = (l: FlowLink) => !active || l.from === active || l.to === active || `${l.from}>${l.to}` === active;
  const hovered = ribbons.find((r) => `${r.link.from}>${r.link.to}` === active);

  return (
    <figure>
      <div className="overflow-x-auto px-5 pb-1">
        <div className="min-w-[680px]">
          <div className="grid" style={{ gridTemplateColumns: columns.map((_, i) => (i ? "minmax(56px,1fr) minmax(0,150px)" : "minmax(0,150px)")).join(" ") }}>
            {columns.map((c, i) => (
              <div key={c.title} className={cn("pb-2 text-[13px] font-semibold text-ink-2", i > 0 && "col-start-auto")} style={{ gridColumn: i * 2 + 1 }}>{c.title}</div>
            ))}
          </div>
          <div
            className="grid [animation:draw-in_.7s_cubic-bezier(.3,0,.1,1)]"
            style={{ height: length, gridTemplateColumns: columns.map((_, i) => (i ? "minmax(56px,1fr) minmax(0,150px)" : "minmax(0,150px)")).join(" ") }}
          >
            {placed.map((list, column) => [
              column > 0 && (
                <svg key={`r${column}`} viewBox={`0 0 100 ${length}`} preserveAspectRatio="none" className="h-full w-full" aria-hidden>
                  <defs>
                    {ribbons.filter((r) => r.column === column - 1).map((r, i) => (
                      <linearGradient key={i} id={`${id}-${column}-${i}`}>
                        <stop offset="0" stopColor={COLOR[r.from]} />
                        <stop offset="1" stopColor={COLOR[r.to]} />
                      </linearGradient>
                    ))}
                  </defs>
                  {ribbons.filter((r) => r.column === column - 1).map((r, i) => (
                    <path
                      key={i}
                      d={ribbonPath(r)}
                      fill={`url(#${id}-${column}-${i})`}
                      className="transition-opacity"
                      opacity={touches(r.link) ? (active ? 0.75 : 0.45) : 0.12}
                      onPointerEnter={() => setActive(`${r.link.from}>${r.link.to}`)}
                      onPointerLeave={() => setActive(null)}
                    />
                  ))}
                </svg>
              ),
              <div key={`c${column}`} className="relative">
                {list.map(({ node, start, size }) => {
                  const inner = (
                    <>
                      <span className="absolute inset-y-0 left-0 w-1 rounded-l-[7px]" style={{ background: COLOR[node.tone] }} aria-hidden />
                      <span className="block truncate text-[13px] leading-tight font-semibold">{node.label}</span>
                      {node.sub && <span className="block truncate text-[13px] leading-tight text-ink-2">{node.sub}</span>}
                    </>
                  );
                  const props = {
                    className: "absolute inset-x-0 flex flex-col justify-center overflow-hidden rounded-[7px] border bg-surface pr-2 pl-3.5",
                    style: { top: start, height: size },
                    title: `${node.label}${node.sub ? `: ${node.sub}` : ""}`,
                    onPointerEnter: () => setActive(node.id),
                    onPointerLeave: () => setActive(null),
                  };
                  return node.href ? <Link key={node.id} href={node.href} {...props} className={cn(props.className, "hover:border-line-strong")}>{inner}</Link> : <div key={node.id} {...props}>{inner}</div>;
                })}
              </div>,
            ])}
          </div>
        </div>
      </div>
      <figcaption className="min-h-10 px-5 pt-2 pb-4 text-[13px] text-ink-2">
        {hovered ? hovered.link.title : label}
      </figcaption>
      <div className="sr-only"><table>
        <caption>{label}</caption>
        <tbody>{links.map((l) => <tr key={`${l.from}>${l.to}`}><td>{l.title}</td></tr>)}</tbody>
      </table></div>
    </figure>
  );
}
