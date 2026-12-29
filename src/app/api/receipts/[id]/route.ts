import { z } from "zod";
import { route } from "@/server/http/route";
import { scopeOf } from "@/server/money-trail/ledger";
import { getOwnedReceipt, updateReceipt } from "@/server/receipts/service";

const flag = z.boolean().optional();

export const GET = route({}, async ({ session, params }) => ({ receipt: await getOwnedReceipt(scopeOf(session), params.id!) }));

export const PATCH = route(
  {
    limit: { name: "receipts", max: 60, windowSeconds: 60 },
    body: z.strictObject({
      note: z
        .string()
        .trim()
        .max(140, "Keep the note to 140 characters or fewer.")
        .refine((v) => !/\d[\d -]{11,}\d/.test(v), "The note looks like it contains a card number. Remove it first.")
        .nullable()
        .optional(),
      privacy: z
        .strictObject({ showMerchant: flag, showAmounts: flag, showTokenAmount: flag, showExactTimes: flag, showFees: flag, showWalletAddress: flag, showSignatures: flag })
        .optional(),
    }),
  },
  ({ session, params, body }) => updateReceipt(session, params.id!, body),
);
