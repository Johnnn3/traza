import { z } from "zod";
import { route } from "@/server/http/route";
import { createReceipt } from "@/server/receipts/service";

export const POST = route(
  { limit: { name: "receipts", max: 60, windowSeconds: 60 }, body: z.strictObject({ trailId: z.uuid() }) },
  async ({ session, body }) => ({ id: (await createReceipt(session, body.trailId)).id }),
);
