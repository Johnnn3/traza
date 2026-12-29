import { notFound } from "next/navigation";
import { z } from "zod";
import { AppError } from "./errors";

/** Loads a record for a page. Someone else's record and a missing one look the same. */
export async function loadOr404<T>(id: string, load: (id: string) => Promise<T>): Promise<T> {
  if (!z.uuid().safeParse(id).success) notFound();
  try {
    return await load(id);
  } catch (e) {
    if (e instanceof AppError && e.code === "not_found") notFound();
    throw e;
  }
}
