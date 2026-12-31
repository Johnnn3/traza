"use client";
import Link from "next/link";
import { useId, useMemo, useState } from "react";
import { cn } from "@/lib/cn";
import { layoutFlow, ribbonPath, type FlowColumn, type FlowLink, type FlowNode, type Tone } from "@/lib/flow";

const COLOR: Record<Tone, string> = { sale: "var(--sale)", funding: "var(--funding)", purchase: "var(--purchase)", muted: "var(--muted-mark)" };

type Data = { columns: FlowColumn[]; links: FlowLink[] };
const linkId = (l: FlowLink) => `${l.from}>${l.to}`;

/**
 * Where USDC went, from left to right. A panel too narrow for that, as on a
 * phone, shows the same amounts as a list of steps instead of cutting them off.
 */
export function FlowChart({ columns, links, height = 300, label }: Data & { height?: number; label: string }) {
  const [active, setActive] = useState<string | null>(null);
  const hovered = links.find((l) => linkId(l) === active);
  return (
    <figure className="@container">
      <div className="hidden px-5 pb-1 @min-[720px]:block"><Ribbons columns={columns} links={links} height={height} active={active} onActive={setActive} /></div>
      <Steps columns={columns} links={links} />
      <figcaption className="px-5 pt-2 pb-4 text-[13px] text-ink-2 @min-[720px]:min-h-10">{hovered ? hovered.title : label}</figcaption>
      <div className="sr-only"><table>
        <caption>{label}</caption>
        <tbody>{links.map((l) => <tr key={linkId(l)}><td>{l.title}</td></tr>)}</tbody>
      </table></div>
    </figure>
  );
}

/** Ribbon thickness is proportional to USDC. */
function Ribbons({ columns, links, height, active, onActive }: Data & { height: number; active: string | null; onActive: (id: string | null) => void }) {
  const id = useId();
  const tallest = Math.max(...columns.map((c) => c.nodes.length));
  const length = Math.max(height, tallest * 58);
  const { placed, ribbons } = useMemo(() => layoutFlow(columns, links, { length, gap: 10, min: 46 }), [columns, links, length]);
  const touches = (l: FlowLink) => !active || l.from === active || l.to === active || linkId(l) === active;
  const gridTemplateColumns = columns.map((_, i) => (i ? "minmax(56px,1fr) minmax(0,150px)" : "minmax(0,150px)")).join(" ");
  return (
    <>
      <div className="grid" style={{ gridTemplateColumns }}>
        {columns.map((c, i) => <div key={c.title} className="pb-2 text-[13px] font-semibold text-ink-2" style={{ gridColumn: i * 2 + 1 }}>{c.title}</div>)}
      </div>
      <div className="grid [animation:draw-in_.7s_cubic-bezier(.3,0,.1,1)]" style={{ height: length, gridTemplateColumns }}>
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
                  onPointerEnter={() => onActive(linkId(r.link))}
                  onPointerLeave={() => onActive(null)}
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
                onPointerEnter: () => onActive(node.id),
                onPointerLeave: () => onActive(null),
              };
              return node.href ? <Link key={node.id} href={node.href} {...props} className={cn(props.className, "hover:border-line-strong")}>{inner}</Link> : <div key={node.id} {...props}>{inner}</div>;
            })}
          </div>,
        ])}
      </div>
    </>
  );
}

/** Bar length is proportional to USDC, on one scale for the whole list. */
function Steps({ columns, links }: Data) {
  const largest = columns.flatMap((c) => c.nodes).reduce((most, n) => (n.value > most ? n.value : most), 1n);
  return (
    <ol className="px-5 @min-[720px]:hidden">
      {columns.map((column, i) => {
        const into = (node: FlowNode) => links.filter((l) => l.to === node.id);
        // With several sources and several destinations, the amounts alone don't say which fed which.
        const showSources = column.nodes.length > 1 && new Set(column.nodes.flatMap(into).map((l) => l.from)).size > 1;
        return (
          <li key={column.title} className="relative pb-5 pl-6 last:pb-2">
            {i < columns.length - 1 && <span className="absolute top-3 -bottom-1.5 left-[5px] w-0.5 bg-line" aria-hidden />}
            <span className="absolute top-1 left-0 size-3 rounded-full" style={{ background: COLOR[column.nodes[0]?.tone ?? "muted"] }} aria-hidden />
            <p className="text-[13px] font-semibold text-ink-2">{column.title}</p>
            <ul>
              {column.nodes.map((node) => (
                <li key={node.id}><StepRow node={node} width={Number((node.value * 1000n) / largest) / 10} sources={showSources ? into(node) : []} /></li>
              ))}
            </ul>
          </li>
        );
      })}
    </ol>
  );
}

function StepRow({ node, width, sources }: { node: FlowNode; width: number; sources: FlowLink[] }) {
  const inner = (
    <>
      <span className="flex items-baseline justify-between gap-4">
        <span className="min-w-0 font-semibold break-words">{node.label}</span>
        {node.sub && <span className="shrink-0 text-sm">{node.sub}</span>}
      </span>
      <span className="mt-1 block h-2 min-w-0.5 rounded-r-[4px]" style={{ width: `${width}%`, background: COLOR[node.tone] }} aria-hidden />
      {sources.map((l) => <span key={l.from} className="mt-1 block text-[13px] text-ink-2">{l.title}</span>)}
    </>
  );
  return node.href ? <Link href={node.href} className="-mx-2 block rounded-md px-2 py-2 hover:bg-sunken">{inner}</Link> : <div className="py-2">{inner}</div>;
}
