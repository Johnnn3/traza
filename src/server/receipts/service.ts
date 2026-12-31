import { randomBytes } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { audit } from "../audit";
import type { Session } from "../auth/service";
import { randomToken } from "../auth/tokens";
import { config } from "../config";
import { db, schema } from "../db";
import { AppError, notFound } from "../errors";
import { scopeOf, withWalletLock, type Scope } from "../money-trail/ledger";
import { getTrail } from "../money-trail/queries";
import { PRIVACY_FIELDS, toPublicReceipt, type Privacy, type PublicReceipt } from "./projection";

const { cardPurchases, moneyTrails, receiptPrivacySettings, receipts, wallets } = schema;
type Receipt = typeof receipts.$inferSelect;

const owned = (scope: Scope, id: string) => and(eq(receipts.id, id), eq(receipts.walletId, scope.walletId), eq(receipts.environment, scope.environment));

/** Unambiguous characters only, since people read these aloud. */
const receiptNumber = () => {
  const alphabet = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
  const chars = [...randomBytes(8)].map((b) => alphabet[b % alphabet.length]).join("");
  return `TRZ-${chars.slice(0, 4)}-${chars.slice(4)}`;
};

export async function createReceipt(session: Session, trailId: string) {
  const scope = scopeOf(session);
  const trail = await getTrail(scope, trailId);
  if (trail.attribution === "pending") throw new AppError("conflict", "TRAZA is still working out which sales this purchase is attributed to. You can create the receipt once that's settled.");
  if (trail.attributedMicro === 0n) throw new AppError("conflict", "A receipt needs at least one sale attributed to the purchase.");
  return withWalletLock(scope, async (tx) => {
    const [existing] = await tx.select().from(receipts).where(and(eq(receipts.trailId, trailId), eq(receipts.walletId, scope.walletId)));
    if (existing) return existing;
    const [receipt] = await tx.insert(receipts).values({ ...scope, trailId, number: receiptNumber() }).returning();
    await tx.insert(receiptPrivacySettings).values({ receiptId: receipt!.id });
    await audit(tx, { action: "receipt.created", userId: session.userId, ...scope, entityType: "receipt", entityId: receipt!.id });
    return receipt!;
  });
}

async function project(receipt: Receipt) {
  const scope: Scope = { walletId: receipt.walletId, environment: receipt.environment };
  const [trail, [settings], [wallet]] = await Promise.all([
    getTrail(scope, receipt.trailId),
    db().select().from(receiptPrivacySettings).where(eq(receiptPrivacySettings.receiptId, receipt.id)),
    db().select({ address: wallets.address }).from(wallets).where(eq(wallets.id, receipt.walletId)),
  ]);
  const privacy = Object.fromEntries(PRIVACY_FIELDS.map((f) => [f, settings![f]])) as Privacy;
  const view = (p: Privacy) => toPublicReceipt({ number: receipt.number, createdAt: receipt.createdAt, note: receipt.note, walletAddress: wallet!.address, trail, privacy: p });
  return { privacy, view };
}

export type OwnedReceipt = {
  id: string;
  trailId: string;
  number: string;
  status: Receipt["status"];
  note: string | null;
  publicUrl: string | null;
  publishedAt: Date | null;
  privacy: Privacy;
  /** Exactly what a visitor gets with the current settings. */
  preview: PublicReceipt;
};

export async function getOwnedReceipt(scope: Scope, id: string): Promise<OwnedReceipt> {
  const [receipt] = await db().select().from(receipts).where(owned(scope, id));
  if (!receipt) throw notFound("receipt");
  const { privacy, view } = await project(receipt);
  return {
    id: receipt.id,
    trailId: receipt.trailId,
    number: receipt.number,
    status: receipt.status,
    note: receipt.note,
    publicUrl: receipt.status === "published" ? `${config().origin}/r/${receipt.publicId}` : null,
    publishedAt: receipt.publishedAt,
    privacy,
    preview: view(privacy),
  };
}

export const listReceipts = (scope: Scope) =>
  db()
    .select({ id: receipts.id, number: receipts.number, status: receipts.status, createdAt: receipts.createdAt, publishedAt: receipts.publishedAt, purchase: cardPurchases })
    .from(receipts)
    .innerJoin(moneyTrails, eq(moneyTrails.id, receipts.trailId))
    .innerJoin(cardPurchases, eq(cardPurchases.id, moneyTrails.purchaseId))
    .where(and(eq(receipts.walletId, scope.walletId), eq(receipts.environment, scope.environment)))
    .orderBy(desc(receipts.createdAt));

export async function updateReceipt(session: Session, id: string, input: { note?: string | null; privacy?: Partial<Privacy> }) {
  const scope = scopeOf(session);
  await db().transaction(async (tx) => {
    const [receipt] = await tx.select().from(receipts).where(owned(scope, id)).for("update");
    if (!receipt) throw notFound("receipt");
    if (input.note !== undefined) await tx.update(receipts).set({ note: input.note || null, updatedAt: new Date() }).where(eq(receipts.id, id));
    if (input.privacy && Object.keys(input.privacy).length) {
      await tx.update(receiptPrivacySettings).set(input.privacy).where(eq(receiptPrivacySettings.receiptId, id));
      await audit(tx, { action: "receipt.privacy_changed", userId: session.userId, ...scope, entityType: "receipt", entityId: id, detail: input.privacy });
    }
  });
}

export async function publishReceipt(session: Session, id: string) {
  const scope = scopeOf(session);
  await db().transaction(async (tx) => {
    const [receipt] = await tx.select().from(receipts).where(owned(scope, id)).for("update");
    if (!receipt) throw notFound("receipt");
    if (receipt.status === "published") return;
    // A new identifier every time, so a link that was taken down never comes back to life.
    await tx
      .update(receipts)
      .set({ status: "published", publicId: randomToken(16), publishedAt: new Date(), unpublishedAt: null, updatedAt: new Date() })
      .where(eq(receipts.id, id));
    await audit(tx, { action: "receipt.published", userId: session.userId, ...scope, entityType: "receipt", entityId: id });
  });
}

export async function unpublishReceipt(session: Session, id: string) {
  const scope = scopeOf(session);
  await db().transaction(async (tx) => {
    const [receipt] = await tx.select().from(receipts).where(owned(scope, id)).for("update");
    if (!receipt) throw notFound("receipt");
    if (receipt.status !== "published") return;
    await tx.update(receipts).set({ status: "unpublished", unpublishedAt: new Date(), updatedAt: new Date() }).where(eq(receipts.id, id));
    await audit(tx, { action: "receipt.unpublished", userId: session.userId, ...scope, entityType: "receipt", entityId: id });
  });
}

/** The only path from a public identifier to receipt data. */
export async function getPublicReceipt(publicId: string): Promise<PublicReceipt> {
  if (!/^[A-Za-z0-9_-]{22}$/.test(publicId)) throw notFound("receipt");
  const [receipt] = await db().select().from(receipts).where(eq(receipts.publicId, publicId));
  if (!receipt || !config().environments.includes(receipt.environment)) throw notFound("receipt");
  if (receipt.status !== "published") throw new AppError("gone", "The owner took this receipt down.");
  const { privacy, view } = await project(receipt);
  return view(privacy);
}
