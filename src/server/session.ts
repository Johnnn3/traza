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
  if (session) return session;
  // A cookie without a session is one that ended: it expired, or the server revoked it.
  redirect((await cookies()).has(sessionCookie()) ? "/sign-in?ended=1" : "/sign-in");
}
