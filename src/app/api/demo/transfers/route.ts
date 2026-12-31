import { z } from "zod";
import { simulateTransfer } from "@/server/demo/simulate";
import { route, unitString } from "@/server/http/route";

export const POST = route(
  { limit: { name: "demo", max: 60, windowSeconds: 60 }, body: z.strictObject({ amountMicro: unitString }) },
  async ({ session, body }) => {
    const { status } = await simulateTransfer(session, body.amountMicro);
    return { status };
  },
);
