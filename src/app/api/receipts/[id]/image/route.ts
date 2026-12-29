import { route } from "@/server/http/route";
import { scopeOf } from "@/server/money-trail/ledger";
import { renderReceiptImage } from "@/server/receipts/image";
import { getOwnedReceipt } from "@/server/receipts/service";

export const GET = route({ limit: { name: "receipts.image", max: 30, windowSeconds: 60 } }, async ({ session, params }) =>
  renderReceiptImage((await getOwnedReceipt(scopeOf(session), params.id!)).preview),
);
