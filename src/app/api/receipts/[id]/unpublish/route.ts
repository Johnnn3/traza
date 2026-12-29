import { route } from "@/server/http/route";
import { unpublishReceipt } from "@/server/receipts/service";

export const POST = route({}, ({ session, params }) => unpublishReceipt(session, params.id!));
