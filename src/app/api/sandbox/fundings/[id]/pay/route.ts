import { route } from "@/server/http/route";
import { simulatePayment } from "@/server/vibed/sandbox";

export const POST = route({ limit: { name: "sandbox", max: 30, windowSeconds: 60 } }, async ({ session, params }) => ({ funding: await simulatePayment(session, params.id!) }));
