import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { mulDiv } from "@/lib/money";
import type { CardSnapshot, FundingState, RequestedFundings } from "../cards/provider";
import { db, schema } from "../db";
import { notFound } from "../errors";
import { ProviderRejectedError } from "../trading/provider";
import { CARD_BALANCE, DEMO_FEE, USDC } from "./data";
import { balances, credit, debit } from "./holdings";
import { after, findOperation, settleOnce, submitOnce } from "./operations";

const { cards } = schema;
const SETTLES_AFTER = 2_200;
/** An "uncertain" demo funding stays unresolved this long, then turns out to have worked. */
const UNCERTAIN_FOR = 12_000;

export class DemoCardsProvider implements RequestedFundings {
  readonly id = "demo-cards";
  readonly environment = "demo" as const;
  readonly canFreeze = true;
  /** Every demo workspace starts with a sample card. */
  readonly issues = [];

  async getCard({ walletId, ref }: { walletId: string; ref: string }): Promise<CardSnapshot> {
    const [card] = await db().select().from(cards).where(and(eq(cards.walletId, walletId), eq(cards.environment, "demo"), eq(cards.providerRef, ref)));
    if (!card) throw notFound("card");
    return { ref, last4: card.last4, currency: card.currency, status: card.status, balanceMicro: (await balances(db(), walletId))[CARD_BALANCE] ?? 0n, balanceAsOf: new Date() };
  }

  async setFrozen() {
    // The demo has no remote card. The service records the new status on TRAZA's copy.
  }

  async quoteFunding(creditMicro: bigint) {
    return { creditMicro, feeMicro: DEMO_FEE.flatMicro + mulDiv(creditMicro, DEMO_FEE.bps, 10_000n), issueFeeMicro: 0n, feeDescription: DEMO_FEE.description };
  }

  async fund(input: Parameters<RequestedFundings["fund"]>[0]) {
    const op = await submitOnce(
      {
        ref: `SAMPLE-LOAD-${randomBytes(12).toString("hex")}`,
        walletId: input.walletId,
        idempotencyKey: `funding:${input.fundingId}`,
        outcome: input.simulate === "fail" || input.simulate === "uncertain" ? input.simulate : "success",
        payload: { credit: `${input.creditMicro}`, fee: `${input.feeMicro}` },
      },
      async (tx) => {
        if (!(await debit(tx, input.walletId, USDC, input.creditMicro + input.feeMicro))) {
          throw new ProviderRejectedError("The demo wallet doesn't hold enough USDC for this amount and its fee.");
        }
      },
    );
    if (op.outcome === "uncertain") throw new Error("Simulated timeout: the provider didn't answer");
    return { ref: op.ref };
  }

  async getFundingStatus({ fundingId }: { fundingId: string }): Promise<FundingState> {
    const op = await findOperation(`funding:${fundingId}`);
    if (!op) return { state: "not_found" };
    const { credit: creditText, fee: feeText } = op.payload as { credit: string; fee: string };
    const [creditedMicro, feeMicro] = [BigInt(creditText), BigInt(feeText)];
    const age = Date.now() - op.submittedAt.getTime();
    const wait = op.outcome === "uncertain" ? UNCERTAIN_FOR : SETTLES_AFTER;
    const { ref } = op;
    if (age < wait) return { ref, state: op.outcome === "uncertain" ? "unknown" : "processing" };
    if (op.outcome === "fail") {
      await settleOnce(op.ref, (tx) => credit(tx, op.walletId, USDC, creditedMicro + feeMicro));
      return { ref, state: "failed", reason: "The simulated card load was declined. Your sample USDC was returned." };
    }
    await settleOnce(op.ref, (tx) => credit(tx, op.walletId, CARD_BALANCE, creditedMicro));
    return { ref, state: "confirmed", at: after(op.submittedAt, wait), creditedMicro, feeMicro };
  }
}
