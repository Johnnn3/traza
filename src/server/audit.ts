import type { Environment } from "@/lib/evidence";
import { schema, type Executor } from "./db";

/** Appends to the audit log. Never pass secrets, signatures or card credentials in `detail`. */
export async function audit(
  tx: Executor,
  entry: {
    action: string;
    userId?: string;
    walletId?: string;
    environment?: Environment;
    entityType?: string;
    entityId?: string;
    detail?: Record<string, string | number | boolean | null>;
  },
) {
  await tx.insert(schema.auditLogs).values(entry);
}
