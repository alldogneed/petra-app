/**
 * AllDog — Meta Lead Ads intake, pure rules (unit-tested, no DB).
 *
 * Stage B (feasibility): the webhook only verifies, parses and stores every leadgen
 * notification in LeadIntake. Nothing creates a lead or sends WhatsApp yet.
 *   ALLDOG_META_LEADS_ENABLED=true  → rows are stored as "received" (processed in a later section);
 *   anything else                   → rows are stored as "skipped" (kept for later processing —
 *                                     Meta still gets 200 and never re-sends).
 * Signature: the same Meta app as the AllDog WhatsApp bot, so the same ALLDOG_WA_APP_SECRET.
 * Page filter: ALLDOG_META_PAGE_ID when set — notifications for any other page are ignored.
 */
import { createHmac, timingSafeEqual } from "crypto";
import { readEnv } from "@/lib/read-env";

export const META_LEAD_PROVIDER = "meta";

export const LEAD_INTAKE_STATUS = {
  received: "received",
  skipped: "skipped",
  created: "created",
  merged: "merged",
  failed: "failed",
} as const;

export function isMetaLeadsEnabled(): boolean {
  return readEnv("ALLDOG_META_LEADS_ENABLED")?.toLowerCase() === "true";
}

/** The status a freshly stored notification gets. */
export function initialIntakeStatus(enabled: boolean = isMetaLeadsEnabled()): string {
  return enabled ? LEAD_INTAKE_STATUS.received : LEAD_INTAKE_STATUS.skipped;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** X-Hub-Signature-256: sha256=<hex HMAC of the RAW body with the app secret>. No secret → false (fail closed). */
export function verifyMetaSignature(rawBody: string, header: string | null, secret: string | undefined): boolean {
  if (!secret || !header || !header.startsWith("sha256=")) return false;
  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  const provided = header.slice("sha256=".length).trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(provided) && safeEqual(provided, expected);
}

/** GET handshake: returns the challenge to echo, or null (→ 403). */
export function verifyHandshake(
  mode: string | null,
  token: string | null,
  challenge: string | null,
  expected: string | undefined
): string | null {
  if (mode !== "subscribe" || !expected || !challenge || !token) return null;
  return safeEqual(token, expected) ? challenge : null;
}

export interface LeadgenNotification {
  leadgenId: string;
  pageId: string | null;
  formId: string | null;
  adId: string | null;
  /** Meta's "adgroup_id" (= the ad) — kept only if ad_id is missing. */
  createdTime: number | null;
}

const str = (v: unknown): string | null =>
  typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : null;

/**
 * { object: "page", entry: [{ id, time, changes: [{ field: "leadgen", value: { leadgen_id, page_id,
 * form_id, ad_id, adgroup_id, created_time } }] }] } → one item per leadgen change.
 * Anything else (other objects / fields, malformed entries) is skipped. Duplicates in one batch are dropped.
 */
export function parseLeadgenPayload(body: unknown): LeadgenNotification[] {
  if (!body || typeof body !== "object") return [];
  const b = body as { object?: unknown; entry?: unknown };
  if (b.object !== "page" || !Array.isArray(b.entry)) return [];
  const out: LeadgenNotification[] = [];
  const seen = new Set<string>();
  for (const entry of b.entry) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as { id?: unknown; changes?: unknown };
    if (!Array.isArray(e.changes)) continue;
    for (const change of e.changes) {
      if (!change || typeof change !== "object") continue;
      const c = change as { field?: unknown; value?: unknown };
      if (c.field !== "leadgen" || !c.value || typeof c.value !== "object") continue;
      const v = c.value as Record<string, unknown>;
      const leadgenId = str(v.leadgen_id);
      if (!leadgenId || seen.has(leadgenId)) continue;
      seen.add(leadgenId);
      const created = typeof v.created_time === "number" ? v.created_time : Number(str(v.created_time));
      out.push({
        leadgenId,
        pageId: str(v.page_id) ?? str(e.id),
        formId: str(v.form_id),
        adId: str(v.ad_id) ?? str(v.adgroup_id),
        createdTime: Number.isFinite(created) && created > 0 ? created : null,
      });
    }
  }
  return out;
}

/** Keeps only notifications for the AllDog page (no ALLDOG_META_PAGE_ID configured → keep all). */
export function forOurPage(items: LeadgenNotification[], pageId: string | undefined): LeadgenNotification[] {
  if (!pageId) return items;
  return items.filter((i) => i.pageId === pageId);
}
