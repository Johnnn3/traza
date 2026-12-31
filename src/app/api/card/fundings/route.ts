import { z } from "zod";
import { PHONE, tidyPhone } from "@/lib/cards";
import { startFunding } from "@/server/cards/service";
import { route, unitString } from "@/server/http/route";

/** The number goes to the card provider and nowhere else. TRAZA doesn't keep it. */
const phone = z.string().max(40).transform(tidyPhone).pipe(z.string().regex(PHONE, "Enter a mobile number with its country code, such as +14155550123."));
const newCard = z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("online") }), z.strictObject({ kind: z.literal("standard"), phone })]);

export const POST = route(
  {
    limit: { name: "fundings.start", max: 30, windowSeconds: 60 },
    body: z.strictObject({
      amountMicro: unitString,
      expectedFeeMicro: z.string().regex(/^\d{1,18}$/).transform(BigInt),
      expectedAttributedMicro: z.string().regex(/^\d{1,18}$/).transform(BigInt).optional(),
      idempotencyKey: z.uuid(),
      newCard: newCard.optional(),
      simulate: z.enum(["success", "fail", "uncertain"]).optional(),
    }),
  },
  async ({ session, body }) => ({ funding: await startFunding(session, body) }),
);
