import { z } from "zod";
import { CARD_KINDS } from "@/lib/cards";
import { quoteFunding } from "@/server/cards/service";
import { route, unitString } from "@/server/http/route";

export const POST = route(
  {
    limit: { name: "fundings.quote", max: 120, windowSeconds: 60 },
    body: z.strictObject({ amountMicro: unitString, newCard: z.strictObject({ kind: z.enum(CARD_KINDS) }).optional() }),
  },
  async ({ session, body }) => ({ quote: await quoteFunding(session, body.amountMicro, body.newCard) }),
);
