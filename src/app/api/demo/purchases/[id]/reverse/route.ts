import { simulatePurchaseReversal } from "@/server/demo/simulate";
import { route } from "@/server/http/route";

export const POST = route({ limit: { name: "demo", max: 60, windowSeconds: 60 } }, ({ session, params }) => simulatePurchaseReversal(session, params.id!));
