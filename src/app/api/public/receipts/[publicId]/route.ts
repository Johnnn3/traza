import { json, route } from "@/server/http/route";
import { getPublicReceipt } from "@/server/receipts/service";

/** no-store everywhere: unpublishing must take effect on the very next request. */
export const GET = route({ auth: false, limit: { name: "public.receipt", max: 600, windowSeconds: 60 } }, async ({ params }) =>
  json({ receipt: await getPublicReceipt(params.publicId!) }, { headers: { "cache-control": "no-store, max-age=0", "x-robots-tag": "noindex" } }),
);
