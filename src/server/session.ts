import "server-only";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { getSession } from "./auth/service";
import { sessionCookie } from "./http/cookies";

export const currentSession = cache(async () => getSession((await cookies()).get(sessionCookie())?.value));

/** For pages. API routes authenticate through `route()`. */
export async function requireSession() {
  const session = await currentSession();
  if (!session) redirect("/sign-in");
  return session;
}
