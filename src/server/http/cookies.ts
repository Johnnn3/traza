import { config } from "../config";

/** `__Host-` makes browsers insist on Secure, Path=/ and no Domain. It needs HTTPS, so local HTTP uses plain names. */
const name = (base: string) => (config().secureCookies ? `__Host-${base}` : base);
export const sessionCookie = () => name("traza_session");
export const challengeCookie = () => name("traza_signin");

export function readCookie(req: Request, cookie: string): string | undefined {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === cookie) return part.slice(i + 1).trim();
  }
  return undefined;
}

export function setCookie(cookie: string, value: string, maxAgeSeconds: number) {
  return `${cookie}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${config().secureCookies ? "; Secure" : ""}`;
}
export const clearCookie = (cookie: string) => setCookie(cookie, "", 0);
