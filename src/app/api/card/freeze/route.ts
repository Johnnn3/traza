import { z } from "zod";
import { setCardFrozen } from "@/server/cards/service";
import { route } from "@/server/http/route";

export const POST = route(
  { limit: { name: "card.freeze", max: 20, windowSeconds: 60 }, body: z.strictObject({ frozen: z.boolean() }) },
  ({ session, body }) => setCardFrozen(session, body.frozen),
);
