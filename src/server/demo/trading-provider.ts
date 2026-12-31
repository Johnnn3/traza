import { randomBytes } from "node:crypto";
import { and, asc, eq, ilike, or } from "drizzle-orm";
import { mulDiv } from "@/lib/money";
import { db, schema } from "../db";
import { AppError } from "../errors";
import { ProviderRejectedError, type Quote, type TokenInfo, type TradeOrder, type TradeState, type TradingProvider } from "../trading/provider";
import { USDC } from "./data";
import { balances, credit, debit } from "./holdings";
import { after, findOperation, settleOnce, submitOnce } from "./operations";

const { tokens } = schema;
const CONFIRMED_AFTER = 1_200;
const FINALIZED_AFTER = 2_800;
const SLIPPAGE_BPS = 50;

/** tokenAmount (base units) at pricePico (1e-12 USDC per whole token), in micro-USDC. */
export const valueMicro = (tokenAmount: bigint, decimals: number, pricePico: bigint) =>
  mulDiv(tokenAmount, pricePico, 10n ** BigInt(decimals) * 1_000_000n);

/** Simulates a trading venue with sample prices. Touches only demo wallets and never a network. */
export class DemoTradingProvider implements TradingProvider {
  readonly id = "demo-trading";
  readonly environment = "demo" as const;

  async searchTokens(query: string): Promise<TokenInfo[]> {
    const q = `%${query.trim().replace(/[\\%_]/g, "\\$&")}%`;
    const rows = await db()
      .select()
      .from(tokens)
      .where(and(eq(tokens.environment, "demo"), or(ilike(tokens.symbol, q), ilike(tokens.name, q), ilike(tokens.mint, q))))
      .orderBy(asc(tokens.symbol))
      .limit(20);
    return rows.map((r) => ({ mint: r.mint, symbol: r.symbol, name: r.name, decimals: r.decimals, description: r.description, pricePico: r.samplePricePico }));
  }

  async getHoldings({ walletId }: { walletId: string }) {
    const { [USDC]: usdcMicro = 0n, ...rest } = await balances(db(), walletId);
    return { usdcMicro, tokens: Object.fromEntries(Object.entries(rest).filter(([asset]) => asset.startsWith("demo-mint-"))) };
  }

  async getQuote({ side, mint, tokenAmount }: { side: "sell" | "buy"; mint: string; tokenAmount: bigint }): Promise<Quote> {
    const [token] = await db().select().from(tokens).where(and(eq(tokens.environment, "demo"), eq(tokens.mint, mint)));
    if (!token?.samplePricePico) throw new AppError("not_found", "That token isn't available in the demo.");
    const usdcMicro = valueMicro(tokenAmount, token.decimals, token.samplePricePico);
    return {
      usdcMicro,
      minUsdcMicro: side === "sell" ? mulDiv(usdcMicro, BigInt(10_000 - SLIPPAGE_BPS), 10_000n) : null,
      slippageBps: SLIPPAGE_BPS,
      networkFeeLamports: 5_000n,
      expiresAt: new Date(Date.now() + 60_000),
    };
  }

  async prepare() {
    return { kind: "none" as const };
  }

  async submit(order: TradeOrder, { simulate }: { simulate?: string }) {
    const asset = order.side === "sell" ? order.mint : USDC;
    const amount = order.side === "sell" ? order.tokenAmount : order.quotedUsdcMicro;
    const op = await submitOnce(
      {
        // Hyphens keep this from ever being a valid base58 Solana signature.
        ref: `SAMPLE-${randomBytes(20).toString("hex")}`,
        walletId: order.walletId,
        idempotencyKey: `trade:${order.tradeId}`,
        outcome: simulate === "fail" ? "fail" : "success",
        payload: { side: order.side, mint: order.mint, tokenAmount: `${order.tokenAmount}`, usdc: `${order.quotedUsdcMicro}` },
      },
      async (tx) => {
        if (!(await debit(tx, order.walletId, asset, amount))) {
          throw new ProviderRejectedError(order.side === "sell" ? "The demo wallet doesn't hold enough of this token." : "The demo wallet doesn't hold enough USDC.");
        }
      },
    );
    return { ref: op.ref, signature: op.ref };
  }

  async getStatus({ tradeId }: { tradeId: string }): Promise<TradeState> {
    const op = await findOperation(`trade:${tradeId}`);
    if (!op) return { state: "not_found" };
    const { side, mint, tokenAmount, usdc } = op.payload as Record<"side" | "mint" | "tokenAmount" | "usdc", string>;
    const age = Date.now() - op.submittedAt.getTime();
    const known = { ref: op.ref, signature: op.ref };
    if (age < CONFIRMED_AFTER) return { ...known, state: "submitted" };

    if (op.outcome === "fail") {
      await settleOnce(op.ref, (tx) => (side === "sell" ? credit(tx, op.walletId, mint, BigInt(tokenAmount)) : credit(tx, op.walletId, USDC, BigInt(usdc))));
      return { ...known, state: "failed", reason: "The simulated transaction failed because the price moved past the slippage limit. Nothing was sold." };
    }
    if (age < FINALIZED_AFTER) return { ...known, state: "confirmed", at: after(op.submittedAt, CONFIRMED_AFTER) };

    // Sales settle 0.01% to 0.30% under the quote, fixed per order, because a quote isn't a result.
    const drift = BigInt(1 + (parseInt(op.ref.slice(-4), 16) % 30));
    const net = side === "sell" ? mulDiv(BigInt(usdc), 10_000n - drift, 10_000n) : BigInt(usdc);
    await settleOnce(op.ref, (tx) => (side === "sell" ? credit(tx, op.walletId, USDC, net) : credit(tx, op.walletId, mint, BigInt(tokenAmount))));
    return { ...known, state: "finalized", at: after(op.submittedAt, FINALIZED_AFTER), netUsdcMicro: net, tokenAmount: BigInt(tokenAmount) };
  }
}
