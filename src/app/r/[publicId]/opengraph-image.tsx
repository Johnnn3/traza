import { notFound } from "next/navigation";
import { AppError } from "@/server/errors";
import { IMAGE_SIZE, renderReceiptImage } from "@/server/receipts/image";
import { getPublicReceipt } from "@/server/receipts/service";

export const dynamic = "force-dynamic";
export const size = IMAGE_SIZE;
export const contentType = "image/png";
export const alt = "TRAZA receipt";

export default async function Image({ params }: { params: Promise<{ publicId: string }> }) {
  try {
    return await renderReceiptImage(await getPublicReceipt((await params).publicId));
  } catch (e) {
    if (e instanceof AppError) notFound();
    throw e;
  }
}
