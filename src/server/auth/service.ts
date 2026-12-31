import { and, eq, gt, isNull, lt } from "drizzle-orm";
import type { Environment } from "@/lib/evidence";
import { audit } from "../audit";
import { config } from "../config";
import { db, schema, type Tx } from "../db";
import { provisionDemoWallet } from "../demo/workspace";
import { AppError } from "../errors";
import { randomNonce, randomToken, sha256 } from "./tokens";
import { buildSignInMessage, isSolanaAddress, verifySolanaSignature } from "./siws";

const { sessions, users, walletAuthNonces, wallets } = schema;

export const NONCE_TTL_MS = 5 * 60_000;
export const SESSION_TTL_MS = 24 * 60 * 60_000;

export type Session = {
  id: string;
  userId: string;
  walletId: string;
  environment: Environment;
  address: string;
  /** Whether this user has proven control of a Solana wallet. */
  hasVerifiedWallet: boolean;
  expiresAt: Date;
};

const requireEnabled = (environment: Environment) => {
  if (!config().environments.includes(environment)) {
    throw new AppError("forbidden", `The ${environment} environment isn't available on this server.`);
  }
};

/* ---------- wallet sign-in ---------- */

export async function createSignInChallenge(address: string, now = new Date()) {
  requireEnabled("live");
  if (!isSolanaAddress(address)) throw new AppError("validation", "That isn't a valid Solana address.");
  const { domain, origin } = config();
  const nonce = randomNonce();
  const browserToken = randomToken();
  const expiresAt = new Date(now.getTime() + NONCE_TTL_MS);
  const message = buildSignInMessage({ domain, origin, address, nonce, issuedAt: now, expiresAt });
  await db().delete(walletAuthNonces).where(lt(walletAuthNonces.expiresAt, new Date(now.getTime() - 24 * 60 * 60_000)));
  await db().insert(walletAuthNonces).values({ nonce, address, domain, message, browserHash: sha256(browserToken), expiresAt });
  return { nonce, message, browserToken, expiresAt };
}

/** `replaces` is the session this browser already has, if any. It ends when the new one starts. */
export async function verifySignIn(
  input: { nonce: string; address: string; signature: string; browserToken: string | undefined; replaces?: Session | null },
  now = new Date(),
) {
  requireEnabled("live");
  // Consume first, atomically. A nonce gets exactly one attempt, valid or not.
  const [challenge] = await db()
    .update(walletAuthNonces)
    .set({ consumedAt: now })
    .where(
      and(
        eq(walletAuthNonces.nonce, input.nonce),
        eq(walletAuthNonces.browserHash, sha256(input.browserToken ?? "")),
        isNull(walletAuthNonces.consumedAt),
        gt(walletAuthNonces.expiresAt, now),
      ),
    )
    .returning();
  if (!challenge) throw new AppError("unauthenticated", "This sign-in request expired or was already used. Try again.");
  if (
    challenge.address !== input.address ||
    challenge.domain !== config().domain ||
    !verifySolanaSignature(challenge.message, challenge.address, input.signature)
  ) {
    await audit(db(), { action: "auth.signature_rejected", environment: "live" });
    throw new AppError("unauthenticated", "We couldn't verify that signature. Try signing in again.");
  }

  return db().transaction(async (tx) => {
    let [wallet] = await tx.select().from(wallets).where(and(eq(wallets.environment, "live"), eq(wallets.address, input.address)));
    if (!wallet) {
      const [user] = await tx.insert(users).values({}).returning();
      await tx
        .insert(wallets)
        .values({ userId: user!.id, environment: "live", kind: "solana", address: input.address, verifiedAt: now })
        .onConflictDoNothing();
      // Re-read: a simultaneous first sign-in may have created the wallet.
      [wallet] = await tx.select().from(wallets).where(and(eq(wallets.environment, "live"), eq(wallets.address, input.address)));
    }
    return openSession(tx, { userId: wallet!.userId, walletId: wallet!.id, environment: "live" }, { action: "auth.signed_in", now, replaces: input.replaces });
  });
}

/* ---------- demo ---------- */

/** Starts an anonymous demo workspace. It proves nothing about any wallet and can never leave the demo. */
export async function startDemoSession(replaces?: Session | null, now = new Date()) {
  requireEnabled("demo");
  return db().transaction(async (tx) => {
    const [user] = await tx.insert(users).values({}).returning();
    const wallet = await provisionDemoWallet(tx, user!.id);
    return openSession(tx, { userId: user!.id, walletId: wallet.id, environment: "demo" }, { action: "auth.demo_started", now, replaces });
  });
}

/* ---------- sessions ---------- */

async function openSession(
  tx: Tx,
  who: { userId: string; walletId: string; environment: Environment },
  { action, now, replaces }: { action: string; now: Date; replaces?: Session | null },
) {
  // The new cookie overwrites the old one, but a copy of the old token would keep working without this.
  if (replaces) {
    await tx.update(sessions).set({ revokedAt: now }).where(and(eq(sessions.id, replaces.id), isNull(sessions.revokedAt)));
    await audit(tx, { action: "auth.session_replaced", userId: replaces.userId, walletId: replaces.walletId, environment: replaces.environment });
  }
  const token = randomToken();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
  await tx.insert(sessions).values({ ...who, tokenHash: sha256(token), expiresAt });
  await audit(tx, { action, ...who });
  return { token, expiresAt, ...who };
}

export async function getSession(token: string | undefined, now = new Date()): Promise<Session | null> {
  if (!token) return null;
  const [row] = await db()
    .select({ session: sessions, address: wallets.address })
    .from(sessions)
    .innerJoin(wallets, eq(wallets.id, sessions.walletId))
    .where(and(eq(sessions.tokenHash, sha256(token)), isNull(sessions.revokedAt), gt(sessions.expiresAt, now)));
  if (!row || !config().environments.includes(row.session.environment)) return null;
  const [verified] = await db()
    .select({ id: wallets.id })
    .from(wallets)
    .where(and(eq(wallets.userId, row.session.userId), eq(wallets.kind, "solana")))
    .limit(1);
  const { id, userId, walletId, environment, expiresAt } = row.session;
  return { id, userId, walletId, environment, expiresAt, address: row.address, hasVerifiedWallet: !!verified };
}

export async function endSession(session: Session) {
  await db().update(sessions).set({ revokedAt: new Date() }).where(eq(sessions.id, session.id));
  await audit(db(), { action: "auth.signed_out", userId: session.userId, walletId: session.walletId, environment: session.environment });
}

export async function switchEnvironment(session: Session, environment: Environment) {
  requireEnabled(environment);
  if (environment === session.environment) return;
  await db().transaction(async (tx) => {
    // Serialise per user so two tabs can't both provision a workspace.
    await tx.select({ id: users.id }).from(users).where(eq(users.id, session.userId)).for("update");
    let [wallet] = await tx
      .select()
      .from(wallets)
      .where(and(eq(wallets.userId, session.userId), eq(wallets.environment, environment), isNull(wallets.retiredAt)));
    if (!wallet && environment === "demo") wallet = await provisionDemoWallet(tx, session.userId);
    if (!wallet) {
      // Signing in is what creates a live wallet. Nothing creates a sandbox one until a provider defines what that is.
      throw environment === "live"
        ? new AppError("forbidden", "Sign in with a Solana wallet to use the Live environment.")
        : new AppError("provider_unavailable", "The Sandbox environment isn't connected to a provider yet.");
    }
    await tx.update(sessions).set({ environment, walletId: wallet.id }).where(eq(sessions.id, session.id));
    await audit(tx, { action: "session.environment_changed", userId: session.userId, walletId: wallet.id, environment, detail: { from: session.environment } });
  });
}
