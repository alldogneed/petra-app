/**
 * AllDog — pulls new Meta Lead Ads leads from the form every minute (pilot main path, Or 4.12.2026).
 * The leadgen webhook (/api/webhooks/alldog-meta-leads) stays in the code, off.
 *
 *   GET /{form_id}/leads?filtering=[time_created > since]   (verified in stage A, both directions)
 *   since = newest stored sourceCreatedAt for the form − 15 min overlap; first run: 7 days back
 *   (storage only — rows older than 30 min at capture never get the proactive WhatsApp, see
 *   isLateCapture). (provider, externalId) is unique → the overlap never adds a second row.
 *
 * Store only, like stage B: ALLDOG_META_LEADS_ENABLED decides "received" vs "skipped"; nothing here
 * creates a Lead or sends WhatsApp.
 *
 * Env: ALLDOG_META_LEADS_POLL_ENABLED=true (off by default), ALLDOG_META_LEADS_TOKEN (the System
 * User AllDog-Leads token itself, not a derived Page token — entered by Or in Vercel, never logged,
 * never stored in the DB; minimum permissions, verified 4.12: leads_retrieval, pages_show_list,
 * pages_read_engagement, ads_read, pages_manage_ads — without the last the pull fails with 100/33), ALLDOG_META_LEAD_FORM_ID,
 * ALLDOG_META_PAGE_ID (stored on each row, like the webhook's page_id), ALLDOG_BUSINESS_ID, ALLDOG_META_TEST_PHONES, ALLDOG_META_GRAPH_VERSION (default v23.0).
 *
 * Failures:
 *   token expired / revoked / missing permission (Graph 190, 102, 10, 200–299) → alert now
 *     (alertAllDogFailure throttles to one per 30 min); nothing stored; the next good run catches up.
 *   transient (5xx, rate limit 4/17/32/613, network) → alert only when the last success is older
 *     than 15 min.
 *   48h watchdog (hourly): no real lead for 48h → "אם הקמפיין פעיל, לבדוק" — the campaign runs in
 *     Or's personal ad account, outside AllDog's Business Manager, so its status is not queried.
 */
import type { Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import { readEnv } from "@/lib/read-env";
import { claimOnce, releaseClaim } from "@/lib/rate-limit";
import { allDogBusinessId } from "@/lib/alldog/config";
import { META_LEAD_PROVIDER, initialIntakeStatus } from "@/lib/alldog/meta-leads/rules";
import {
  isDummyTestLead,
  isTestPhone,
  parseMetaAnswers,
  parseMetaTime,
  type MetaDisclaimerResponse,
  type MetaFieldDatum,
} from "@/lib/alldog/meta-leads/fields";

export const POLL_OVERLAP_MS = 15 * 60 * 1000;
export const FIRST_RUN_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
export const TRANSIENT_ALERT_AFTER_S = 15 * 60;
export const NO_LEADS_ALERT_MS = 48 * 60 * 60 * 1000;
const PAGE_LIMIT = 100;
const MAX_PAGES = 10;
const OK_MARKER = "alldog-meta-poll:ok";
const WATCHDOG_MARKER = "alldog-meta-poll:watchdog";

export const LEAD_FIELDS =
  "id,created_time,field_data,ad_id,adset_id,campaign_id,form_id,is_organic,platform,custom_disclaimer_responses";

export function isMetaLeadsPollEnabled(): boolean {
  return readEnv("ALLDOG_META_LEADS_POLL_ENABLED")?.toLowerCase() === "true";
}

export interface PollConfig {
  token: string;
  formId: string;
  businessId: string;
  version: string;
}

/** Missing pieces by env name (never the values). */
export function pollConfig(): { config: PollConfig | null; missing: string[] } {
  const token = readEnv("ALLDOG_META_LEADS_TOKEN");
  const formId = readEnv("ALLDOG_META_LEAD_FORM_ID");
  const businessId = allDogBusinessId();
  const missing = [
    !token && "ALLDOG_META_LEADS_TOKEN",
    !formId && "ALLDOG_META_LEAD_FORM_ID",
    !businessId && "ALLDOG_BUSINESS_ID",
  ].filter((m): m is string => !!m);
  if (missing.length) return { config: null, missing };
  return {
    config: { token: token!, formId: formId!, businessId: businessId!, version: readEnv("ALLDOG_META_GRAPH_VERSION") || "v23.0" },
    missing,
  };
}

/** Rolling window while the poll is healthy: the time filter moves every run (Or, 4.12). */
export const ROLLING_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Marker "a run succeeded in the last 24h" (RateLimitBucket claim, renewed on every success). */
const RECENT_OK_MARKER = "alldog-meta-poll:ok-24h";

/**
 * since:
 *   a successful run in the last 24h → now − 24h (rolling: the URL changes every minute; repeats are
 *                                       dropped by the (provider, externalId) unique key);
 *   otherwise (outage > 24h / first run) → newest stored − 15 min, nothing stored → now − 7 days,
 *                                       so nothing created during the outage is skipped.
 */
export function computeSince(newest: Date | null, now: Date, recentSuccess: boolean = false): Date {
  if (recentSuccess) return new Date(now.getTime() - ROLLING_WINDOW_MS);
  return newest ? new Date(newest.getTime() - POLL_OVERLAP_MS) : new Date(now.getTime() - FIRST_RUN_LOOKBACK_MS);
}

/** True when the 24h success marker is alive. Checking must not leave a marker behind. */
async function hadRecentSuccess(): Promise<boolean> {
  const claimed = await claimOnce(RECENT_OK_MARKER, ROLLING_WINDOW_MS / 1000);
  if (claimed) await releaseClaim(RECENT_OK_MARKER);
  return !claimed;
}

export function buildLeadsUrl(cfg: Pick<PollConfig, "formId" | "version">, since: Date): string {
  const filtering = JSON.stringify([{ field: "time_created", operator: "GREATER_THAN", value: Math.floor(since.getTime() / 1000) }]);
  const qs = new URLSearchParams({ fields: LEAD_FIELDS, filtering, limit: String(PAGE_LIMIT) });
  return `https://graph.facebook.com/${cfg.version}/${encodeURIComponent(cfg.formId)}/leads?${qs.toString()}`;
}

export class GraphError extends Error {
  constructor(message: string, readonly kind: "auth" | "transient" | "other", readonly code?: number) {
    super(message);
    this.name = "GraphError";
  }
}

/**
 * Graph error → auth (token / permission: alert now) | transient (retry next minute) | other.
 * 100 / subcode 33 on our own form = missing permission (stage A: the pull without pages_manage_ads).
 */
export function classifyGraphError(status: number, err: { code?: number; error_subcode?: number; message?: string } | null | undefined): GraphError["kind"] {
  const code = err?.code;
  if (code === 100 && err?.error_subcode === 33) return "auth";
  if (code === 190 || code === 102 || code === 10 || (typeof code === "number" && code >= 200 && code <= 299)) return "auth";
  if (status === 401 || status === 403) return "auth";
  if (code === 1 || code === 2 || code === 4 || code === 17 || code === 32 || code === 341 || code === 613) return "transient";
  if (status >= 500 || status === 429) return "transient";
  return "other";
}

export interface GraphLead {
  id?: string;
  created_time?: string;
  field_data?: MetaFieldDatum[];
  ad_id?: string;
  adset_id?: string;
  campaign_id?: string;
  form_id?: string;
  is_organic?: boolean;
  platform?: string;
  custom_disclaimer_responses?: MetaDisclaimerResponse[];
}

/**
 * One Graph lead → LeadIntake row data. ad / adset / campaign ids may be missing (organic, test,
 * or no access to Or's personal ad account) — they are optional everywhere.
 */
export function toIntakeRow(lead: GraphLead, ctx: { businessId: string; formId: string; status: string; testPhones?: string; pageId?: string | null }) {
  if (!lead.id) return null;
  const answers = parseMetaAnswers(lead.field_data, lead.custom_disclaimer_responses);
  const sourceCreatedAt = parseMetaTime(lead.created_time);
  const testPhone = isTestPhone(answers.phone, ctx.testPhones);
  return {
    businessId: ctx.businessId,
    provider: META_LEAD_PROVIDER,
    externalId: String(lead.id),
    pageId: ctx.pageId || null,
    formId: lead.form_id || ctx.formId,
    adId: lead.ad_id || null,
    adsetId: lead.adset_id || null,
    campaignId: lead.campaign_id || null,
    sourceCreatedAt,
    answersJson: {
      fieldData: Array.isArray(lead.field_data) ? lead.field_data : [],
      disclaimer: Array.isArray(lead.custom_disclaimer_responses) ? lead.custom_disclaimer_responses : [],
      parsed: answers,
      isOrganic: lead.is_organic ?? null,
      platform: lead.platform ?? null,
    },
    consentGiven: answers.consentGiven,
    consentAt: answers.consentGiven ? sourceCreatedAt : null,
    isTest: isDummyTestLead(lead.field_data) || testPhone,
    testPhone,
    status: ctx.status,
  };
}

type FetchFn = typeof fetch;

/** Every page from `url` (max 10 × 100). Throws GraphError. The token goes in a header, never the URL. */
export async function fetchAllLeads(url: string, token: string, fetchFn: FetchFn = fetch): Promise<GraphLead[]> {
  const out: GraphLead[] = [];
  let next: string | null = url;
  for (let page = 0; next && page < MAX_PAGES; page++) {
    let res: Response;
    try {
      res = await fetchFn(next, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) });
    } catch (err) {
      throw new GraphError(`network: ${err instanceof Error ? err.message : String(err)}`, "transient");
    }
    const body = (await res.json().catch(() => null)) as { data?: GraphLead[]; paging?: { next?: string }; error?: { code?: number; error_subcode?: number; message?: string } } | null;
    if (!res.ok || body?.error) {
      const e = body?.error;
      throw new GraphError(`${res.status} ${e?.code ?? ""} ${e?.message ?? ""}`.trim(), classifyGraphError(res.status, e), e?.code);
    }
    out.push(...(Array.isArray(body?.data) ? body!.data : []));
    // paging.next carries the cursor; drop any access_token Meta may echo — the header carries it.
    next = body?.paging?.next ? stripAccessToken(body.paging.next) : null;
  }
  return out;
}

export function stripAccessToken(u: string): string {
  try {
    const url = new URL(u);
    url.searchParams.delete("access_token");
    return url.toString();
  } catch {
    return u;
  }
}

/** Max lead ids echoed in one run's response (the response is kept in net._http_response). */
export const RUN_IDS_LIMIT = 20;

export interface RunLeadId {
  id: string;
  createdTime: string | null;
}

/**
 * What Meta returned this run, for diagnosis — lead id + Meta created_time only (no name, no phone).
 * newIds = returned ids that were not in LeadIntake before this run.
 */
export function summarizeRunIds(
  leads: GraphLead[],
  existingIds: Iterable<string>,
  now: Date = new Date(),
): { ids: RunLeadId[]; newIds: string[]; newLeads: Array<RunLeadId & { lagSec: number | null }> } {
  const known = new Set(existingIds);
  const ids = leads
    .filter((l) => !!l.id)
    .map((l) => ({ id: String(l.id), createdTime: typeof l.created_time === "string" ? l.created_time : null }));
  const fresh = ids.filter((x) => !known.has(x.id)).slice(0, RUN_IDS_LIMIT);
  return {
    ids: ids.slice(0, RUN_IDS_LIMIT),
    newIds: fresh.map((x) => x.id),
    // Capture lag = this run − Meta created_time (Or, 4.12: measured on every captured lead).
    newLeads: fresh.map((x) => {
      const t = parseMetaTime(x.createdTime);
      return { ...x, lagSec: t ? Math.round((now.getTime() - t.getTime()) / 1000) : null };
    }),
  };
}

async function existingExternalIds(externalIds: string[]): Promise<string[]> {
  if (!externalIds.length) return [];
  const found = await prisma.leadIntake.findMany({
    where: { provider: META_LEAD_PROVIDER, externalId: { in: externalIds } },
    select: { externalId: true },
  });
  return found.map((f) => f.externalId);
}

/** Store new rows; rows that came in earlier without answers (webhook) get them filled in. */
async function storeRows(rows: NonNullable<ReturnType<typeof toIntakeRow>>[]): Promise<number> {
  if (!rows.length) return 0;
  const data = rows.map((x) => ({ ...x, answersJson: x.answersJson as unknown as Prisma.InputJsonValue }));
  const r = await prisma.leadIntake.createMany({ data, skipDuplicates: true });
  if (r.count < rows.length) {
    const bare = await prisma.leadIntake.findMany({
      where: { provider: META_LEAD_PROVIDER, externalId: { in: rows.map((x) => x.externalId) }, sourceCreatedAt: null },
      select: { id: true, externalId: true },
    });
    for (const b of bare) {
      const row = rows.find((x) => x.externalId === b.externalId);
      if (!row) continue;
      await prisma.leadIntake.update({
        where: { id: b.id },
        data: {
          adsetId: row.adsetId, campaignId: row.campaignId, adId: row.adId, sourceCreatedAt: row.sourceCreatedAt,
          answersJson: row.answersJson as unknown as Prisma.InputJsonValue, consentGiven: row.consentGiven, consentAt: row.consentAt,
          isTest: row.isTest, testPhone: row.testPhone,
        },
      });
    }
  }
  return r.count;
}

export const EXPIRY_WARN_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * debug_token data → what to tell Or. expires_at 0 = never (the AllDog-Leads token was created with
 * "Never"; the daily check confirms it). data_access_expires_at is checked the same way.
 */
export function tokenExpiryProblem(
  data: { is_valid?: boolean; expires_at?: number; data_access_expires_at?: number } | null | undefined,
  now: Date,
): string | null {
  if (!data) return null;
  if (data.is_valid === false) return "הטוקן של משיכת הלידים ממטה לא תקין (debug_token)";
  const soon = (sec?: number) => !!sec && sec * 1000 - now.getTime() < EXPIRY_WARN_MS;
  if (soon(data.expires_at)) return `הטוקן של משיכת הלידים ממטה פג ב-${new Date(data.expires_at! * 1000).toISOString().slice(0, 10)}`;
  if (soon(data.data_access_expires_at)) return `הגישה לנתונים של טוקן משיכת הלידים פגה ב-${new Date(data.data_access_expires_at! * 1000).toISOString().slice(0, 10)}`;
  return null;
}

/**
 * Templates whose status goes into the daily check when ALLDOG_WA_WABA_ID is set. Listed here = status
 * reported only; nothing sends meta_lead_reminder until it is APPROVED and Or says so (5.12).
 * sales_call_reminder = the call reminder of part 6.
 */
export const META_FLOW_TEMPLATES = ["meta_lead_first_contact", "meta_lead_first_contact_basic", "meta_lead_reminder", "sales_call_reminder"];

async function templateStatuses(fetchFn: FetchFn): Promise<Record<string, string> | null> {
  const waba = readEnv("ALLDOG_WA_WABA_ID");
  const token = readEnv("ALLDOG_WA_TOKEN");
  if (!waba || !token) return null;
  try {
    const version = readEnv("ALLDOG_WA_GRAPH_VERSION") || "v23.0";
    const res = await fetchFn(`https://graph.facebook.com/${version}/${waba}/message_templates?fields=name,status&limit=200`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json().catch(() => null)) as { data?: Array<{ name?: string; status?: string }> } | null;
    if (!res.ok || !body?.data) return null;
    const out: Record<string, string> = {};
    for (const name of META_FLOW_TEMPLATES) out[name] = body.data.find((t) => t.name === name)?.status ?? "MISSING";
    return out;
  } catch {
    return null;
  }
}

/**
 * Once a day. The token debugs itself. The result (validity, expiry, days left) is stored
 * (cron-config.ts) and returned as `config.token` on every run. Meta refusing the check → alert
 * (once a day), so a silent "unavailable" can never hide a token problem (Or, 5.12).
 */
export async function dailyTokenCheck(cfg: PollConfig, now: Date, fetchFn: FetchFn): Promise<"ok" | "alerted" | "not_due" | "unavailable"> {
  if (!(await claimOnce("alldog-meta-poll:token-check", 24 * 60 * 60))) return "not_due";
  const { saveTokenCheck, expiryFields } = await import("@/lib/alldog/meta-leads/cron-config");
  const templates = await templateStatuses(fetchFn);
  const unavailable = async (errorCode: number | null, why: string) => {
    await saveTokenCheck({ status: "unavailable", checkedAt: now.toISOString(), isValid: null, expiresAt: null, dataAccessExpiresAt: null, daysToExpiry: null, errorCode, templates });
    await alert(why, "בדיקת הטוקן של משיכת הלידים ממטה נכשלה (debug_token). המשיכה עצמה ממשיכה; לבדוק את הטוקן ידנית.");
    return "unavailable" as const;
  };
  try {
    const qs = new URLSearchParams({ input_token: cfg.token });
    const res = await fetchFn(`https://graph.facebook.com/${cfg.version}/debug_token?${qs.toString()}`, {
      headers: { Authorization: `Bearer ${cfg.token}` },
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json().catch(() => null)) as { data?: { is_valid?: boolean; expires_at?: number; data_access_expires_at?: number }; error?: { code?: number } } | null;
    if (!res.ok || body?.error || !body?.data) {
      console.warn("alldog meta poll: debug_token unavailable", res.status, body?.error?.code ?? "");
      return await unavailable(body?.error?.code ?? null, `debug_token_unavailable_${res.status}`);
    }
    const exp = expiryFields(body.data.expires_at, now);
    const dataExp = expiryFields(body.data.data_access_expires_at, now);
    const problem = tokenExpiryProblem(body.data, now);
    const alerted = problem ? await alert(problem, "להחליף את ALLDOG_META_LEADS_TOKEN ב-Vercel (טוקן חדש של AllDog-Leads)") : false;
    const status = alerted ? "alerted" : "ok";
    await saveTokenCheck({
      status,
      checkedAt: now.toISOString(),
      isValid: body.data.is_valid ?? null,
      expiresAt: exp.at,
      dataAccessExpiresAt: dataExp.at,
      daysToExpiry: exp.days,
      errorCode: null,
      templates,
    });
    return status;
  } catch (err) {
    console.warn("alldog meta poll: debug_token failed", err instanceof Error ? err.message : err);
    return await unavailable(null, "debug_token_failed");
  }
}

export interface PollResult {
  skipped?: "disabled" | "not_configured";
  /** rolling = now − 24h; catch_up = newest stored − 15 min (no success in 24h). */
  window?: "rolling" | "catch_up";
  /** The time_created filter sent to Meta (ISO). */
  since?: string;
  fetched?: number;
  stored?: number;
  /** Lead ids (+ Meta created_time) Graph returned this run — no name / phone. */
  ids?: RunLeadId[];
  /** Of those, the ids not in LeadIntake before this run. */
  newIds?: string[];
  /** The new ones with the capture lag (seconds from Meta created_time to this run). */
  newLeads?: Array<RunLeadId & { lagSec: number | null }>;
  error?: string;
  watchdog?: "ok" | "alerted" | "no_reference" | "not_due";
  tokenCheck?: "ok" | "alerted" | "not_due" | "unavailable";
}

async function alert(error: unknown, detail: string): Promise<boolean> {
  const { alertAllDogFailure } = await import("@/lib/alldog/failure-alerts");
  return alertAllDogFailure({ kind: "meta_leads", error, detail });
}

/** One run. Never throws. */
export async function pollMetaLeads(opts: { now?: Date; fetchFn?: FetchFn } = {}): Promise<PollResult> {
  if (!isMetaLeadsPollEnabled()) return { skipped: "disabled" };
  const now = opts.now ?? new Date();
  const { config, missing } = pollConfig();
  if (!config) {
    await alert("not_configured", `משיכת לידים ממטה מופעלת אבל חסר: ${missing.join(", ")}`);
    return { skipped: "not_configured" };
  }
  const result: PollResult = {};
  try {
    const newest = await prisma.leadIntake.findFirst({
      where: { provider: META_LEAD_PROVIDER, formId: config.formId, sourceCreatedAt: { not: null } },
      orderBy: { sourceCreatedAt: "desc" },
      select: { sourceCreatedAt: true },
    });
    const recent = await hadRecentSuccess();
    const since = computeSince(newest?.sourceCreatedAt ?? null, now, recent);
    result.window = recent ? "rolling" : "catch_up";
    result.since = since.toISOString();
    const leads = await fetchAllLeads(buildLeadsUrl(config, since), config.token, opts.fetchFn);
    const ctx = { businessId: config.businessId, formId: config.formId, status: initialIntakeStatus(), testPhones: readEnv("ALLDOG_META_TEST_PHONES"), pageId: readEnv("ALLDOG_META_PAGE_ID") ?? null };
    const rows = leads.map((l) => toIntakeRow(l, ctx)).filter((r): r is NonNullable<typeof r> => !!r);
    result.fetched = leads.length;
    const before = await existingExternalIds(rows.map((r) => r.externalId));
    Object.assign(result, summarizeRunIds(leads, before, now));
    result.stored = await storeRows(rows);
    // Success: the "last success" marker lives 15 min.
    await releaseClaim(OK_MARKER);
    await claimOnce(OK_MARKER, TRANSIENT_ALERT_AFTER_S);
    await releaseClaim(RECENT_OK_MARKER);
    await claimOnce(RECENT_OK_MARKER, ROLLING_WINDOW_MS / 1000);
  } catch (err) {
    const kind = err instanceof GraphError ? err.kind : "other";
    result.error = `${kind}: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300);
    console.error("alldog meta poll:", result.error);
    if (kind === "auth") {
      await alert(err, "משיכת לידים ממטה נעצרה — הטוקן פג, בוטל או חסרה הרשאה. הלידים יימשכו אחרי החלפת הטוקן.");
    } else if (await claimOnce(OK_MARKER, TRANSIENT_ALERT_AFTER_S)) {
      // The marker had expired → no successful run in the last 15 min.
      await alert(err, "משיכת לידים ממטה נכשלת כבר 15 דקות לפחות");
    }
  }
  result.watchdog = await noLeadsWatchdog(config.formId, now).catch(() => "not_due" as const);
  result.tokenCheck = await dailyTokenCheck(config, now, opts.fetchFn ?? fetch);
  return result;
}

/**
 * Reference = newest REAL lead (by Meta time, else capture time); no real lead yet → the oldest
 * stored row of the form (the first poll stores the stage A test lead). No rows → cannot tell.
 */
export function shouldAlertNoLeads(newestReal: Date | null, oldestAny: Date | null, now: Date): boolean {
  const ref = newestReal ?? oldestAny;
  return !!ref && now.getTime() - ref.getTime() > NO_LEADS_ALERT_MS;
}

async function noLeadsWatchdog(formId: string, now: Date): Promise<PollResult["watchdog"]> {
  if (!(await claimOnce(WATCHDOG_MARKER, 60 * 60))) return "not_due";
  const [real, oldest] = await Promise.all([
    prisma.leadIntake.findFirst({
      where: { provider: META_LEAD_PROVIDER, formId, isTest: false },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true, sourceCreatedAt: true },
    }),
    prisma.leadIntake.findFirst({ where: { provider: META_LEAD_PROVIDER, formId }, orderBy: { createdAt: "asc" }, select: { createdAt: true } }),
  ]);
  if (!real && !oldest) return "no_reference";
  if (!shouldAlertNoLeads(real ? real.sourceCreatedAt ?? real.createdAt : null, oldest?.createdAt ?? null, now)) return "ok";
  // One alert per 48h quiet period.
  if (!(await claimOnce("alldog-meta-poll:no-leads-alert", NO_LEADS_ALERT_MS / 1000))) return "ok";
  if (!(await alert("לא נקלט אף ליד ממטה 48 שעות", "אם הקמפיין פעיל, לבדוק."))) {
    // Throttled by another meta_leads alert in the last 30 min → try again next hour.
    await releaseClaim("alldog-meta-poll:no-leads-alert");
    return "ok";
  }
  return "alerted";
}
