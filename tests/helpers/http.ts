import { generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import bs58 from "bs58";

export const ORIGIN = "http://localhost:3000";
type Handler = (req: Request, ctx: { params: Promise<Record<string, string> | undefined> }) => Promise<Response>;

/** Calls route handlers the way a browser would, keeping cookies between requests. Each one has an address of its own. */
export class Browser {
  cookies = new Map<string, string>();
  private readonly address = [10, ...randomBytes(3)].join(".");
  async call(handler: Handler, body?: unknown, opts: { method?: string; params?: Record<string, string>; origin?: string | null; url?: string } = {}) {
    const method = opts.method ?? "POST";
    const headers = new Headers({ cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "), "x-forwarded-for": this.address });
    const origin = opts.origin === undefined ? ORIGIN : opts.origin;
    if (method !== "GET" && origin) headers.set("origin", origin);
    if (body !== undefined) headers.set("content-type", "application/json");
    const res = await handler(new Request(opts.url ?? `${ORIGIN}/api/test`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), {
      // Next.js passes undefined, not {}, on routes with no dynamic segment.
      params: Promise.resolve(opts.params),
    });
    for (const line of res.headers.getSetCookie()) {
      const [pair = ""] = line.split(";");
      const i = pair.indexOf("=");
      if (/Max-Age=0/.test(line)) this.cookies.delete(pair.slice(0, i));
      else this.cookies.set(pair.slice(0, i), pair.slice(i + 1));
    }
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, data: JSON.parse(text) };
  }
}

export function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return { address: bs58.encode(raw), privateKey, sign: (message: string, key: KeyObject = privateKey) => bs58.encode(sign(null, Buffer.from(message), key)) };
}
