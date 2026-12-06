/**
 * AllDog staff alerts to the sales rep (Racheli) — template order + a fallback when the WhatsApp
 * does not reach her (Or, 6.12). Only with ALLDOG_STAFF_ALERT_FALLBACK_ENABLED=true; off = every
 * caller sends exactly what it sent before.
 *
 * Why: `petra_alldog_owner_alert` is frequency-capped by Meta (131049). Meta answers "accepted",
 * the failure arrives later on the status webhook, so the template chain never moves on and the
 * alert is silently lost. With the flag on:
 *   1. chain = petra_staff_alert (new UTILITY, Or submits it) → petra_lead_notification →
 *      petra_biz_lead_alert (both proven: delivered + read). petra_alldog_owner_alert is not used.
 *   2. Meta rejects every template at send time → right away: an email to Racheli + an alert to Or.
 *   3. Meta accepted, then reported `failed` on the status webhook → the same fallback, once per
 *      message. The alert's content is kept in AuditLog keyed by the wamid (no new table).
 * Never throws.
 */
import prisma from "@/lib/prisma";
import { readEnv } from "@/lib/read-env";
import { claimOnce } from "@/lib/rate-limit";
import { toWhatsAppPhone } from "@/lib/utils";
import { maskPhone } from "@/lib/whatsapp-failure";
import { allDogBusinessId, voiceAgentSettings } from "@/lib/alldog/config";
import type { ChainSendResult, TemplateStep } from "@/lib/whatsapp-template-chain";

const LOG = "[alldog-staff-alert]";

/** New UTILITY template for staff alerts — submitted by Or on the platform WABA. NOT in meta-template-catalog
 *  (that list is auto-submitted by the sync-platform-templates cron). Until approved, Meta rejects it and the
 *  chain moves on. Params: [alert type, name, phone, problem, area, stage]. */
export const STAFF_ALERT_TEMPLATE = "petra_staff_alert";
/** Approved "new lead" templates — 5 params: [name, phone, service, area, source] (as lead-alert.ts sends them). */
export const LEAD_ALERT_TEMPLATES = ["petra_lead_notification", "petra_biz_lead_alert"] as const;
/** Flows whose failed WhatsApp to Racheli gets the fallback. */
export const STAFF_ALERT_CONTEXTS = new Set(["meta_watchdog", "voice_rep_alert", "lead_alert"]);
export const STAFF_ALERT_AUDIT_ACTION = "ALLDOG_STAFF_ALERT_SENT";
export const NOT_GIVEN = "לא צוין";
const WEEK_SECONDS = 7 * 24 * 60 * 60;

export function isStaffAlertFallbackOn(): boolean {
  return readEnv("ALLDOG_STAFF_ALERT_FALLBACK_ENABLED")?.toLowerCase() === "true";
}

export interface StaffAlertFields {
  /** e.g. "ליד ממטה לא טופל 3 שעות עבודה" */
  type: string;
  name: string;
  phone: string | null;
  problem?: string | null;
  area?: string | null;
  stage?: string | null;
}

/** What Racheli's email and Or's alert show. `who` has the full phone (Racheli); `maskedWho` goes to Or. */
export interface StaffAlertContent {
  title: string;
  who: string;
  maskedWho: string;
  details: string;
  url: string;
}

/** Meta rejects empty params and params with newlines → one line, never empty. */
const clean = (v: string | null | undefined, max: number): string =>
  (v ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim().slice(0, max) || NOT_GIVEN;

/** The chain with the flag on. Pure — tested. */
export function staffAlertSteps(f: StaffAlertFields, sourceLabel: string): TemplateStep[] {
  const staff: TemplateStep = {
    name: STAFF_ALERT_TEMPLATE,
    params: [clean(f.type, 120), clean(f.name, 120), clean(f.phone, 40), clean(f.problem, 300), clean(f.area, 120), clean(f.stage, 80)],
  };
  // Same shape as lead-alert.ts: the name carries a short label in brackets, like "(חוזר) דנה".
  const leadParams = [clean(`(${sourceLabel}) ${f.name}`, 120), clean(f.phone, 40), clean(f.problem, 200), clean(f.area, 120), clean(f.stage, 80)];
  return [staff, ...LEAD_ALERT_TEMPLATES.map((name) => ({ name, params: leadParams }))];
}

/** Area / problem / stage name of a lead, for the template. */
export async function leadAlertFields(businessId: string, leadId: string | null): Promise<{ problem: string | null; area: string | null; stage: string | null }> {
  if (!leadId) return { problem: null, area: null, stage: null };
  try {
    const lead = await prisma.lead.findFirst({
      where: { id: leadId, businessId },
      select: { problem: true, area: true, city: true, requestedService: true, stage: true },
    });
    if (!lead) return { problem: null, area: null, stage: null };
    const stage = lead.stage ? await prisma.leadStage.findFirst({ where: { id: lead.stage, businessId }, select: { name: true } }) : null;
    return { problem: lead.problem || lead.requestedService || null, area: lead.area || lead.city || null, stage: stage?.name ?? null };
  } catch {
    return { problem: null, area: null, stage: null };
  }
}

export function isSalesRepPhone(toPhone: string | null | undefined): boolean {
  const { salesRepPhone } = voiceAgentSettings();
  if (!salesRepPhone || !toPhone) return false;
  return toWhatsAppPhone(toPhone) === toWhatsAppPhone(salesRepPhone);
}

/** Racheli's email: ALLDOG_SALES_REP_EMAIL, else the email of ALLDOG_SALES_REP_USER_ID (active member only). */
export async function salesRepEmail(businessId: string): Promise<string | null> {
  const fromEnv = readEnv("ALLDOG_SALES_REP_EMAIL");
  if (fromEnv) return fromEnv;
  const { salesRepUserId } = voiceAgentSettings();
  if (!salesRepUserId) return null;
  const member = await prisma.businessUser
    .findFirst({ where: { businessId, userId: salesRepUserId, isActive: true }, select: { user: { select: { email: true } } } })
    .catch(() => null);
  return member?.user?.email || null;
}

/** Keep the alert's content for the status webhook (a later `failed` for this wamid). */
export async function rememberStaffAlert(wamid: string, businessId: string, context: string, content: StaffAlertContent): Promise<void> {
  try {
    await prisma.auditLog.create({
      data: {
        action: STAFF_ALERT_AUDIT_ACTION,
        actorBusinessId: businessId,
        targetType: "whatsapp_message",
        targetId: wamid,
        metadataJson: JSON.stringify({ context, ...content }),
      },
    });
  } catch (err) {
    console.error(`${LOG} could not keep the alert for the webhook:`, err instanceof Error ? err.message : err);
  }
}

/**
 * lead-alert.ts (platform-wide "new lead" alert): keep the content of an AllDog alert that went to Racheli,
 * so a later `failed` on the webhook gets the fallback. Anything else → nothing. Flag off → nothing.
 */
export async function rememberLeadAlertForRep(p: { businessId: string; toPhone: string; wamid: string | undefined; content: StaffAlertContent }): Promise<void> {
  if (!p.wamid || !isStaffAlertFallbackOn()) return;
  if (p.businessId !== allDogBusinessId() || !isSalesRepPhone(p.toPhone)) return;
  await rememberStaffAlert(p.wamid, p.businessId, "lead_alert", p.content);
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/**
 * The WhatsApp to Racheli did not arrive → an email to her + an alert to Or (WhatsApp + email).
 * Once per `key` (claimOnce, 7 days). Returns what went out.
 */
export async function staffAlertFallback(p: {
  businessId: string;
  key: string;
  content: StaffAlertContent;
  reason: string;
}): Promise<{ sent: boolean; email: string | null }> {
  try {
    if (!(await claimOnce(`alldog-staff-fallback:${p.key}`, WEEK_SECONDS))) return { sent: false, email: null };
    const { content: c } = p;
    const email = await salesRepEmail(p.businessId);
    if (email) {
      const { sendEmail } = await import("@/lib/email");
      await sendEmail({
        to: email,
        subject: `התראה מפטרה: ${c.title}`.slice(0, 200),
        html: `<div dir="rtl" style="font-family: Arial, sans-serif; text-align: right;">
          <h2 style="color:#ea580c;">${escapeHtml(c.title)}</h2>
          <p>${escapeHtml(c.who)}<br/>${escapeHtml(c.details)}</p>
          <p><a href="${escapeHtml(c.url)}" style="color:#f97316;font-weight:bold;">לפתיחה בפטרה</a></p>
          <p style="color:#64748b;font-size:13px;">ההתראה נשלחה במייל כי הוואטסאפ לא נמסר.</p>
        </div>`,
      }).catch((e) => console.error(`${LOG} email to the rep failed:`, e instanceof Error ? e.message : e));
    } else {
      console.warn(`${LOG} no email for the rep (ALLDOG_SALES_REP_EMAIL / ALLDOG_SALES_REP_USER_ID) — Or only`);
    }
    const { notifyOwnerAllDog } = await import("@/lib/notify-owner");
    await notifyOwnerAllDog({
      title: `ההתראה לרחלי בוואטסאפ לא נמסרה · ${c.title}`.slice(0, 120),
      lines: [c.maskedWho, c.details, `סיבה: ${p.reason}`.slice(0, 200), email ? "נשלח לה מייל במקום" : "אין לה כתובת מייל במערכת, לא נשלח מייל"],
      url: c.url,
    }).catch(() => {});
    return { sent: true, email };
  } catch (err) {
    console.error(`${LOG} fallback failed:`, err instanceof Error ? err.message : err);
    return { sent: false, email: null };
  }
}

/**
 * Send a staff alert to Racheli. Flag off → exactly the caller's old chain (`legacySteps`).
 * Flag on → staffAlertSteps; success → kept for the webhook; every template rejected → fallback now.
 */
export async function sendStaffAlert(p: {
  businessId: string;
  to: string;
  context: string;
  /** Once-key for the immediate fallback, e.g. the conversation id. */
  alertKey: string;
  fields: StaffAlertFields;
  /** Short label for the "new lead" templates' name param, e.g. "לא טופל". */
  sourceLabel: string;
  content: StaffAlertContent;
  legacySteps: TemplateStep[];
  /** Templates placed before the staff chain (e.g. petra_voice_call_alert). */
  leadingSteps?: TemplateStep[];
}): Promise<ChainSendResult> {
  const { sendWithTemplateChain } = await import("@/lib/whatsapp-template-chain");
  const on = isStaffAlertFallbackOn();
  const steps = on ? [...(p.leadingSteps ?? []), ...staffAlertSteps(p.fields, p.sourceLabel)] : p.legacySteps;
  const r = await sendWithTemplateChain({
    to: p.to,
    steps,
    fallbackBody: `${p.content.title}\n${p.content.who}\n${p.content.details}\n${p.content.url}`,
    businessId: p.businessId,
    context: p.context,
    templateOnly: true,
  }).catch((e): ChainSendResult => ({ success: false, error: e instanceof Error ? e.message : String(e), failedTemplates: [] }));
  if (!on) return r;
  if (r.success && r.messageSid) {
    await rememberStaffAlert(r.messageSid, p.businessId, p.context, p.content);
  } else if (!r.success) {
    await staffAlertFallback({ businessId: p.businessId, key: `${p.context}:send:${p.alertKey}`, content: p.content, reason: "כל התבניות נדחו בשליחה" });
  }
  return r;
}

/**
 * Status webhook: Meta reported `failed` for a message. Handles it when it is a staff alert to Racheli
 * from AllDog (flag on). Returns true when handled (the caller skips its generic alert).
 */
export async function onStaffAlertDeliveryFailed(
  log: { wamid: string; businessId: string | null; context: string | null; toPhone: string | null },
  err?: { code?: number; title?: string } | null
): Promise<boolean> {
  try {
    if (!isStaffAlertFallbackOn()) return false;
    if (!log.context || !STAFF_ALERT_CONTEXTS.has(log.context)) return false;
    const businessId = allDogBusinessId();
    if (!businessId || log.businessId !== businessId) return false;
    if (!isSalesRepPhone(log.toPhone)) return false;

    const row = await prisma.auditLog.findFirst({
      where: { action: STAFF_ALERT_AUDIT_ACTION, actorBusinessId: businessId, targetId: log.wamid },
      select: { metadataJson: true },
    });
    let content: StaffAlertContent | null = null;
    if (row) {
      try {
        const m = JSON.parse(row.metadataJson) as Partial<StaffAlertContent>;
        if (m.title && m.url) content = { title: m.title, who: m.who ?? "", maskedWho: m.maskedWho ?? "", details: m.details ?? "", url: m.url };
      } catch {
        /* fall through to the generic content */
      }
    }
    if (!content) {
      const { appUrl } = await import("@/lib/alldog/leads");
      content = {
        title: "התראה לרחלי לא נמסרה",
        who: maskPhone(log.toPhone),
        maskedWho: maskPhone(log.toPhone),
        details: `פרטי ההתראה לא נשמרו (${log.context}). כדאי לבדוק את הלידים והמשימות בפטרה.`,
        url: `${appUrl()}/leads`,
      };
    }
    const reason = [err?.code, err?.title].filter((v) => v != null && v !== "").join(" ") || "Meta דיווחה על כשל מסירה";
    await staffAlertFallback({ businessId, key: `wamid:${log.wamid}`, content, reason });
    return true;
  } catch (e) {
    console.error(`${LOG} webhook handling failed:`, e instanceof Error ? e.message : e);
    return false;
  }
}
