import type { Environment } from "@/lib/evidence";
import { config } from "./config";

export type Alert = {
  kind: "operation_needs_review" | "funding_unresolved" | "event_ignored" | "unexpected_live_event" | "wallet_not_reconciled" | "job_failing" | "transaction_mismatch";
  summary: string;
  environment?: Environment;
  entityType?: string;
  entityId?: string;
  detail?: Record<string, string | number | boolean | null>;
};

/**
 * Tells an operator that something needs a person. Every alert is one line of
 * JSON in the error log, and is also posted to ALERT_WEBHOOK_URL when that is
 * set. It carries record ids and codes only: no addresses, amounts, names or
 * provider messages. A failed delivery never affects the caller.
 */
export async function raiseAlert(alert: Alert) {
  const body = JSON.stringify({ text: `TRAZA: ${alert.summary}`, at: new Date().toISOString(), ...alert });
  console.error(body);
  const { alertWebhookUrl } = config();
  if (!alertWebhookUrl) return;
  try {
    const res = await fetch(alertWebhookUrl, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(5_000), redirect: "error" });
    if (!res.ok) console.error(`Alert webhook answered ${res.status}`);
  } catch (error) {
    console.error(`Alert webhook failed: ${(error as Error).name}`);
  }
}
