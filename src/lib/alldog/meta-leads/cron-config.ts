/**
 * AllDog Meta leads — what the cron reports about its own setup on every run (Or, 5.12.2026), so
 * the daily pulse check can read it from net._http_response without any token of its own.
 * Never a secret: flags as booleans, test phones as their last 4 digits, the token's validity as
 * last stored by the daily check (AuditLog row, no new table).
 */
import prisma from "@/lib/prisma";
import { readEnv } from "@/lib/read-env";
import { isWaBotEnabled } from "@/lib/alldog/config";

export const TOKEN_CHECK_ACTION = "ALLDOG_META_TOKEN_CHECK";

export type TokenCheckStatus = "ok" | "alerted" | "unavailable";

export interface StoredTokenCheck {
  status: TokenCheckStatus;
  checkedAt: string;
  isValid: boolean | null;
  /** ISO date; null = never expires (expires_at 0) or unknown. */
  expiresAt: string | null;
  dataAccessExpiresAt: string | null;
  /** Whole days from checkedAt; null when it never expires / unknown. */
  daysToExpiry: number | null;
  /** Meta error code when debug_token was refused. */
  errorCode: number | null;
  /** Template name → status (only when ALLDOG_WA_WABA_ID is set). */
  templates?: Record<string, string> | null;
}

const flag = (name: string) => readEnv(name)?.toLowerCase() === "true";

/** "+972500000000, 0542560964" → ["0000", "0964"]. Pure — tested. */
export function testPhoneTails(list: string | undefined): string[] {
  if (!list) return [];
  return list
    .split(/[,\s]+/)
    .map((p) => p.replace(/\D/g, ""))
    .filter((d) => d.length >= 4)
    .map((d) => d.slice(-4));
}

/** expires_at seconds → ISO / days left. 0 or missing = never / unknown. Pure — tested. */
export function expiryFields(sec: number | null | undefined, now: Date): { at: string | null; days: number | null } {
  if (!sec) return { at: null, days: null };
  const ms = sec * 1000;
  return { at: new Date(ms).toISOString(), days: Math.floor((ms - now.getTime()) / 86_400_000) };
}

export async function saveTokenCheck(check: StoredTokenCheck): Promise<void> {
  await prisma.auditLog
    .create({ data: { action: TOKEN_CHECK_ACTION, targetType: "setting", targetId: "ALLDOG_META_LEADS_TOKEN", metadataJson: JSON.stringify(check) } })
    .catch((err) => console.warn("alldog meta poll: token check not saved", err instanceof Error ? err.message : err));
}

export async function lastTokenCheck(): Promise<StoredTokenCheck | null> {
  const row = await prisma.auditLog
    .findFirst({ where: { action: TOKEN_CHECK_ACTION }, orderBy: { timestamp: "desc" }, select: { metadataJson: true } })
    .catch(() => null);
  if (!row) return null;
  try {
    return JSON.parse(row.metadataJson) as StoredTokenCheck;
  } catch {
    return null;
  }
}

export interface MetaCronConfig {
  pollEnabled: boolean;
  metaLeadsEnabled: boolean;
  waEnabled: boolean;
  botEnabled: boolean;
  botNudgeEnabled: boolean;
  testPhonesLast4: string[];
  token: StoredTokenCheck | null;
}

export async function metaCronConfig(): Promise<MetaCronConfig> {
  return {
    pollEnabled: flag("ALLDOG_META_LEADS_POLL_ENABLED"),
    metaLeadsEnabled: flag("ALLDOG_META_LEADS_ENABLED"),
    waEnabled: flag("ALLDOG_META_LEADS_WA_ENABLED"),
    botEnabled: isWaBotEnabled(),
    // Same default as nudge.ts: on unless explicitly "false".
    botNudgeEnabled: readEnv("ALLDOG_BOT_NUDGE_ENABLED")?.toLowerCase() !== "false",
    testPhonesLast4: testPhoneTails(readEnv("ALLDOG_META_TEST_PHONES")),
    token: await lastTokenCheck(),
  };
}
