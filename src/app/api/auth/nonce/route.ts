import { z } from "zod";
import { createSignInChallenge, NONCE_TTL_MS } from "@/server/auth/service";
import { challengeCookie, setCookie } from "@/server/http/cookies";
import { json, route } from "@/server/http/route";

export const POST = route(
  { auth: false, limit: { name: "auth.nonce", max: 60, windowSeconds: 60 }, body: z.strictObject({ address: z.string().max(64) }) },
  async ({ body }) => {
    const { nonce, message, browserToken } = await createSignInChallenge(body.address);
    return json({ nonce, message }, { headers: { "set-cookie": setCookie(challengeCookie(), browserToken, NONCE_TTL_MS / 1000) } });
  },
);
