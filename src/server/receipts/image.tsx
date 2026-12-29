import { readFile } from "node:fs/promises";
import path from "node:path";
import { ImageResponse } from "next/og";
import { EVIDENCE } from "@/lib/evidence";
import { layoutFlow, ribbonPath, type Tone } from "@/lib/flow";
import { receiptView } from "@/lib/receipt-view";
import type { PublicReceipt } from "./projection";

export const IMAGE_SIZE = { width: 1200, height: 630 };
const COLOR: Record<Tone, string> = { sale: "#3ecb9c", funding: "#7ea2f7", purchase: "#ff8a5e", muted: "#7d928b" };
const font = (weight: 500 | 700) => readFile(path.join(process.cwd(), `src/assets/fonts/hanken-grotesk-latin-${weight}-normal.woff`));

/** Draws only what the public projection contains. */
export async function renderReceiptImage(receipt: PublicReceipt) {
  const v = receiptView(receipt);
  const L = 400;
  const W = 640;
  const colW = 160;
  const gapW = (W - colW * 3) / 2;
  const { placed, ribbons } = layoutFlow(v.columns, v.links, { length: L, gap: 12, min: 58 });
  const evidence = [...new Set(v.events.map((e) => EVIDENCE[e.evidence].label))].join(", ");
  const merchant = receipt.purchase.merchant ?? "Card purchase";

  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", background: "#0b2c24", color: "#eaf5f0", padding: 56, fontFamily: "Hanken", justifyContent: "space-between" }}>
        <div style={{ display: "flex", flexDirection: "column", width: 410, justifyContent: "space-between" }}>
          <div style={{ display: "flex", alignItems: "center", fontSize: 30, fontWeight: 700, letterSpacing: 2 }}>TRAZA</div>
          <div style={{ display: "flex", flexDirection: "column" }}>
            <div style={{ display: "flex", fontSize: 34, lineHeight: 1.15 }}>{merchant.length > 48 ? `${merchant.slice(0, 47)}…` : merchant}</div>
            {v.headline && <div style={{ display: "flex", fontSize: v.headline.length > 10 ? 58 : 80, fontWeight: 700, letterSpacing: -2 }}>{v.headline}</div>}
            <div style={{ display: "flex", fontSize: 24, color: "#c9dfd6", marginTop: 14, lineHeight: 1.35 }}>{v.story}</div>
          </div>
          <div style={{ display: "flex", flexDirection: "column", fontSize: 19, color: "#a9c7bc" }}>
            <div style={{ display: "flex" }}>{`Evidence: ${evidence}`}</div>
            <div style={{ display: "flex", marginTop: 4 }}>{`${receipt.number}${v.note ? `. ${v.note}` : ""}`}</div>
          </div>
        </div>
        <div style={{ display: "flex", position: "relative", width: W, height: L + 40, marginTop: 40 }}>
          {v.columns.map((c, i) => (
            <div key={c.title} style={{ display: "flex", position: "absolute", top: 0, left: i * (colW + gapW), fontSize: 20, color: "#a9c7bc" }}>{c.title}</div>
          ))}
          {[0, 1].map((i) => (
            <svg key={i} width={gapW} height={L} viewBox={`0 0 100 ${L}`} preserveAspectRatio="none" style={{ position: "absolute", top: 40, left: colW + i * (colW + gapW) }}>
              {ribbons.filter((r) => r.column === i).map((r, k) => <path key={k} d={ribbonPath(r)} fill={COLOR[r.from]} opacity={0.6} />)}
            </svg>
          ))}
          {placed.flatMap((list, i) =>
            list.map(({ node, start, size }) => (
              <div key={node.id} style={{ display: "flex", flexDirection: "column", justifyContent: "center", position: "absolute", top: 40 + start, left: i * (colW + gapW), width: colW, height: size, borderRadius: 8, padding: "0 12px", background: COLOR[node.tone], color: "#08211b", fontSize: 19, overflow: "hidden" }}>
                <div style={{ display: "flex", fontWeight: 700 }}>{node.label.length > 14 ? `${node.label.slice(0, 13)}…` : node.label}</div>
                {node.sub && <div style={{ display: "flex" }}>{node.sub}</div>}
              </div>
            )),
          )}
        </div>
      </div>
    ),
    {
      ...IMAGE_SIZE,
      fonts: [
        { name: "Hanken", data: await font(500), weight: 500 },
        { name: "Hanken", data: await font(700), weight: 700 },
      ],
      headers: { "cache-control": "no-store, max-age=0", "x-robots-tag": "noindex" },
    },
  );
}
