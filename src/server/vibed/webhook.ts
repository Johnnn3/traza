import { createHmac, timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { raiseAlert } from "../alerts";
import { syncCard, syncFunding } from "../cards/service";
import { config } from "../config";
import { db, schema } from "../db";
import { AppError } from "../errors";
import { readCapped } from "../http/read";
import { errorResponse, json } from "../http/route";
import { forgetAnswers } from "./cards-provider";
import { vibedRef, vibedTime } from "./client";

const { cardFundings, cards, providerEvents } = schema;

/* A webhook only tells TRAZA where to look. After checking that Vibed sent it,
 * TRAZA asks Vibed's API about that payment or card, and that answer is what
 * gets recorded. So nothing in a webhook can put money on a card, and one that
 * goes missing is made up for by the background checks. */

const FROM = { environment: "sandbox", provider: "vibed" } as const;
/** Vibed's events are far smaller than this. */
const MAX_BODY_BYTES = 64 * 1024;
/** Vibed repeats an event for about a day. After three, it isn't Vibed that is repeating it. */
const MAX_AGE_MS = 3 * 24 * 60 * 60_000;

const envelope = z.object({
  id: vibedRef,
  type: z.string().regex(/^[a-z]+(\.[a-z_]+)*$/).max(60),
  created_at: vibedTime,
  // Optional here, so that an event without it still gets the check, and the alert, below.
  livemode: z.unknown().optional(),
  data: z.unknown().optional(),
});
const aboutPayment = z.object({ payment: z.object({ id: vibedRef }) }).transform((d) => ({ paymentRef: d.payment.id }));
const aboutCard = z.object({ card_id: vibedRef }).transform((d) => ({ cardRef: d.card_id }));

/**
 * The events TRAZA acts on. The others are acknowledged and nothing of them is
 * kept. That matters most for `card.otp`, which has a verification code in it.
 */
const SUBJECT: Record<string, typeof aboutPayment | typeof aboutCard> = {
  "payment.completed": aboutPayment,
  "payment.failed": aboutPayment,
  "payment.expired": aboutPayment,
  "payment.underpaid": aboutPayment,
  "card.issued": aboutCard,
  "card.failed": aboutCard,
  "card.transaction": aboutCard,
  "topup.completed": aboutCard,
  "topup.failed": aboutCard,
};

/** `X-Vibed-Signature` is the hex HMAC-SHA256 of the exact bytes of the body. */
function isSigned(body: Buffer, signature: string | null, secret: string) {
  if (!signature || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  return timingSafeEqual(createHmac("sha256", secret).update(body).digest(), Buffer.from(signature, "hex"));
}

const unreadable = () => new AppError("bad_request", "This isn't an event that Vibed's documentation describes.");

/** Answers Vibed's webhooks. It has no session or Origin header to check, so it doesn't go through `route()`. */
export async function receiveWebhook(req: Request): Promise<Response> {
  try {
    const { environments, vibedSandbox } = config();
    const secret = environments.includes(FROM.environment) ? vibedSandbox?.webhookSecret : null;
    if (!secret) throw new AppError("not_found", "We couldn't find that.");
    const body = await readCapped(req.body, MAX_BODY_BYTES);
    if (!body) throw new AppError("bad_request", "This request is too large.");
    // Before this check passes, nothing is parsed, stored or logged.
    if (!isSigned(body, req.headers.get("x-vibed-signature"), secret)) throw new AppError("unauthenticated", "The signature of this request isn't right.");
    await receive(body.toString("utf8"));
    // Any 2xx tells Vibed not to send this event again.
    return json({ ok: true });
  } catch (error) {
    return errorResponse(error);
  }
}

async function receive(body: string) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw unreadable();
  }
  const event = envelope.safeParse(parsed).data;
  if (!event) throw unreadable();
  // From the button in Vibed's dashboard. That it got this far is the answer.
  if (event.type === "test.ping") return;
  if (event.livemode !== false) {
    await raiseAlert({
      kind: "unexpected_live_event",
      summary: "a webhook that isn't marked as a test reached the sandbox, and nothing was done with it",
      environment: FROM.environment,
      detail: { type: event.type },
    });
    return;
  }
  if (Date.now() - Date.parse(event.created_at) > MAX_AGE_MS) throw new AppError("bad_request", "This event is too old.");
  const subject = SUBJECT[event.type];
  if (!subject) return;
  const about = subject.safeParse(event.data).data;
  if (!about) throw unreadable();

  // Only its ids are kept. Each event is acted on once, but one that failed halfway may be tried again.
  const eventId = `webhook:${event.id}`;
  await db().insert(providerEvents).values({ ...FROM, eventId, type: event.type, payload: about }).onConflictDoNothing();
  const thisEvent = and(eq(providerEvents.environment, FROM.environment), eq(providerEvents.provider, FROM.provider), eq(providerEvents.eventId, eventId));
  const [row] = await db().select({ status: providerEvents.status }).from(providerEvents).where(thisEvent);
  if (row!.status !== "received") return;

  forgetAnswers();
  const walletId = await ("paymentRef" in about ? lookAtPayment(about.paymentRef) : lookAtCard(about.cardRef));
  await db()
    .update(providerEvents)
    .set(walletId ? { status: "processed", walletId, processedAt: new Date() } : { status: "ignored", ignoredReason: "it's about something TRAZA didn't start", processedAt: new Date() })
    .where(thisEvent);
}

/* Both return the wallet it belongs to, or null for something made elsewhere with the same Vibed account. */

async function lookAtPayment(ref: string) {
  const [funding] = await db()
    .select({ id: cardFundings.id, walletId: cardFundings.walletId })
    .from(cardFundings)
    .where(and(eq(cardFundings.environment, FROM.environment), eq(cardFundings.provider, FROM.provider), eq(cardFundings.providerRef, ref)));
  if (!funding) return null;
  await syncFunding({ walletId: funding.walletId, environment: FROM.environment }, funding.id);
  return funding.walletId;
}

async function lookAtCard(ref: string) {
  const [card] = await db()
    .select({ id: cards.id, walletId: cards.walletId })
    .from(cards)
    .where(and(eq(cards.environment, FROM.environment), eq(cards.provider, FROM.provider), eq(cards.providerRef, ref)));
  if (!card) return null;
  await syncCard({ walletId: card.walletId, environment: FROM.environment }, card.id);
  return card.walletId;
}
