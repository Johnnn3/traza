/**
 * Geometry for trail diagrams. Ledger bigints become numbers here and only
 * here, purely to place pixels. No amount is ever read back from a layout.
 */
export type Tone = "sale" | "funding" | "purchase" | "muted";
export type FlowNode = { id: string; label: string; sub?: string; value: bigint; tone: Tone; href?: string };
export type FlowLink = { from: string; to: string; value: bigint; title: string };
export type FlowColumn = { title: string; nodes: FlowNode[] };

export type Placed = { node: FlowNode; start: number; size: number };
export type Ribbon = { link: FlowLink; from: Tone; to: Tone; a0: number; a1: number; b0: number; b1: number; column: number };

const MIN_RIBBON = 1.5;

/** Stacks nodes along `length`. Ribbon thickness uses one scale everywhere; small nodes only get a taller box. */
export function layoutFlow(columns: FlowColumn[], links: FlowLink[], opts: { length: number; gap: number; min: number }) {
  const { length, gap, min } = opts;
  const used = (column: FlowColumn, scale: number) =>
    column.nodes.reduce((sum, n) => sum + Math.max(min, Number(n.value) * scale), 0) + gap * Math.max(0, column.nodes.length - 1);
  let lo = 0;
  let hi = Math.max(...columns.map((c) => length / Math.max(1, c.nodes.reduce((s, n) => s + Number(n.value), 0))), 0);
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (columns.every((c) => used(c, mid) <= length)) lo = mid;
    else hi = mid;
  }
  const scale = lo;

  const placed = columns.map((column) => {
    let cursor = (length - used(column, scale)) / 2;
    return column.nodes.map((node): Placed => {
      const size = Math.max(min, Number(node.value) * scale);
      const start = cursor;
      cursor += size + gap;
      return { node, start, size };
    });
  });

  const index = new Map(placed.flatMap((list, column) => list.map((p, row) => [p.node.id, { p, column, row }] as const)));
  const thickness = (l: FlowLink) => Math.max(MIN_RIBBON, Number(l.value) * scale);
  const sorted = links
    .filter((l) => index.has(l.from) && index.has(l.to) && l.value > 0n)
    .sort((x, y) => index.get(x.from)!.row - index.get(y.from)!.row || index.get(x.to)!.row - index.get(y.to)!.row);
  const cursors = new Map<string, number>();
  const take = (id: string, side: "in" | "out", size: number) => {
    const key = `${id}:${side}`;
    const { p } = index.get(id)!;
    if (!cursors.has(key)) {
      const total = sorted.filter((l) => (side === "out" ? l.from : l.to) === id).reduce((s, l) => s + thickness(l), 0);
      cursors.set(key, p.start + (p.size - total) / 2);
    }
    const start = cursors.get(key)!;
    cursors.set(key, start + size);
    return [start, start + size] as const;
  };
  const ribbons = sorted.map((link): Ribbon => {
    const size = thickness(link);
    const [a0, a1] = take(link.from, "out", size);
    const [b0, b1] = take(link.to, "in", size);
    return { link, from: index.get(link.from)!.p.node.tone, to: index.get(link.to)!.p.node.tone, a0, a1, b0, b1, column: index.get(link.from)!.column };
  });
  return { placed, ribbons };
}

const n = (v: number) => v.toFixed(2);
/** Ribbon between x=0 and x=100, or y=0 and y=100 when vertical. */
export const ribbonPath = (r: Pick<Ribbon, "a0" | "a1" | "b0" | "b1">, vertical = false, depth = 100) => {
  const pt = (along: number, across: number) => (vertical ? `${n(across)},${n(along)}` : `${n(along)},${n(across)}`);
  const h = depth / 2;
  return `M${pt(0, r.a0)} C${pt(h, r.a0)} ${pt(h, r.b0)} ${pt(depth, r.b0)} L${pt(depth, r.b1)} C${pt(h, r.b1)} ${pt(h, r.a1)} ${pt(0, r.a1)} Z`;
};
