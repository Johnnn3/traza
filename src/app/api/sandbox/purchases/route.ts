import { z } from "zod";
import { route, unitString } from "@/server/http/route";
import { simulateCardPurchase } from "@/server/vibed/sandbox";

export const POST = route(
  {
    limit: { name: "sandbox", max: 30, windowSeconds: 60 },
    body: z.strictObject({
      amountMinor: unitString.refine((v) => v <= 100_000_00n, "Enter $100,000 or less."),
      merchant: z.string().trim().min(1, "Enter a shop name.").max(40, "Use a shorter shop name."),
      outcome: z.enum(["approved", "declined"]),
    }),
  },
  ({ session, body }) => simulateCardPurchase(session, body),
);
