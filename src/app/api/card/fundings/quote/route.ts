import { z } from "zod";
import { quoteFunding } from "@/server/cards/service";
import { route, unitString } from "@/server/http/route";

export const POST = route(
  { limit: { name: "fundings.quote", max: 120, windowSeconds: 60 }, body: z.strictObject({ amountMicro: unitString }) },
  async ({ session, body }) => ({ quote: await quoteFunding(session, body.amountMicro) }),
);
