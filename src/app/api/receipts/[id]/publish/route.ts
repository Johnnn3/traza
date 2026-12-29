import { route } from "@/server/http/route";
import { publishReceipt } from "@/server/receipts/service";

export const POST = route({ limit: { name: "receipts", max: 60, windowSeconds: 60 } }, ({ session, params }) => publishReceipt(session, params.id!));
