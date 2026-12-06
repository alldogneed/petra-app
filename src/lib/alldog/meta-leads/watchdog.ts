/**
 * AllDog part 4 — watchdog for Meta leads handed to Racheli (Or, 5.12):
 * a Meta conversation in handoff that nobody handled for 3 of Racheli's working hours
 * (Sun–Thu 09:00–19:00, holidays out — RACHELI_HOURS) → ONCE per conversation:
 *   - Racheli: a HIGH task + a WhatsApp alert (ALLDOG_SALES_REP_PHONE, templates only);
 *   - Or: the same WhatsApp alert, during the pilot — ALLDOG_META_WATCHDOG_NOTIFY_OWNER=false turns it off;
 *   - test leads: never.
 * "Handled" = a rep wrote in the WhatsApp chat (lastHumanAt), "אני מטפלת" was clicked, or an answered
 * call was logged on the lead — all after the handoff. Msg #8 (after hours) is the bot, not a person.
 * Only with ALLDOG_META_BOT_RULES_ENABLED. Called every minute from the Meta leads cron. Never throws.
 */
import prisma from "@/lib/prisma";
import { readEnv } from "@/lib/read-env";
import { claimOnce } from "@/lib/rate-limit";
import { maskPhone } from "@/lib/whatsapp-failure";
import { toWhatsAppPhone } from "@/lib/utils";
import { allDogBusinessId, voiceAgentSettings } from "@/lib/alldog/config";
import { addLeadCallLog, appUrl, isPlaceholderLeadName } from "@/lib/alldog/leads";
import { isAnsweredCallLog } from "@/lib/alldog/form-lead-rules";
import { META_LEAD_PROVIDER } from "@/lib/alldog/meta-leads/rules";
import { isMetaBotRulesEnabled, isWithinRacheliHours, racheliHoursMsBetween } from "@/lib/alldog-bot/meta-rules";
import { holidayBlocks, isMetaConversation } from "@/lib/alldog-bot/meta-conversation";

const LOG = "[alldog-meta-watchdog]";

/** 3 of Racheli's working hours. */
export const META_WATCHDOG_MS = 3 * 60 * 60 * 1000;
/** Persistent marker: the alert went out for this conversation (once per conversation). */
export const META_WATCHDOG_KIND = "meta_watchdog_alerted";
/** Older handoffs are not alerted (e.g. when the flag is first turned on). */
export const META_WATCHDOG_LOOKBACK_MS = 14 * 24 * 60 * 60 * 1000;
export const META_WATCHDOG_TASK_PREFIX = "ליד ממטה לא טופל 3 שעות עבודה";
export const META_WATCHDOG_CONTEXT = "meta_watchdog";

/** Or's copy of the alert — on unless ALLDOG_META_WATCHDOG_NOTIFY_OWNER=false (pilot default: on). */
export function isWatchdogOwnerCopyOn(): boolean {
  return readEnv("ALLDOG_META_WATCHDOG_NOTIFY_OWNER")?.toLowerCase() !== "false";
}

/** Pure — tested. */
export function watchdogDue(i: {
  handoffAt: Date | null;
  now: Date;
  handled: boolean;
  alerted: boolean;
  test: boolean;
  holidays?: Array<{ startAt: Date; endAt: Date; reason: string | null }>;
}): boolean {
  if (!i.handoffAt || i.handled || i.alerted || i.test) return false;
  return racheliHoursMsBetween(i.handoffAt, i.now, i.holidays ?? []) >= META_WATCHDOG_MS;
}

/** Title + lines of the alert. Pure — tested. */
export function watchdogAlertText(a: { name: string; phone: string; handoffAt: Date }): { title: string; who: string; details: string } {
  const at = new Intl.DateTimeFormat("he-IL", { timeZone: "Asia/Jerusalem", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).format(a.handoffAt);
  return {
    title: `${META_WATCHDOG_TASK_PREFIX} · ${a.name}`.slice(0, 120),
    who: `${a.name} · ${a.phone}`.slice(0, 200),
    details: `הועבר לנציגה ${at} ועדיין אין מענה (וואטסאפ / שיחה / "אני מטפלת")`,
  };
}

async function isTestLead(businessId: string, leadId: string): Promise<boolean> {
  const row = await prisma.leadIntake.findFirst({
    where: { businessId, provider: META_LEAD_PROVIDER, leadId, OR: [{ isTest: true }, { testPhone: true }] },
    select: { id: true },
  });
  return !!row;
}

async function wasHandled(conv: { id: string; lastHumanAt: Date | null }, leadId: string, handoffAt: Date): Promise<boolean> {
  if (conv.lastHumanAt && conv.lastHumanAt.getTime() >= handoffAt.getTime()) return true;
  const { META_REP_TOOK_KIND } = await import("@/lib/alldog-bot/rep");
  const took = await prisma.waBotMessage.findFirst({ where: { conversationId: conv.id, role: "system", kind: META_REP_TOOK_KIND }, select: { id: true } });
  if (took) return true;
  const calls = await prisma.callLog.findMany({ where: { leadId, createdAt: { gte: handoffAt } }, select: { type: true, summary: true } });
  return calls.some(isAnsweredCallLog);
}

async function alert(businessId: string, conv: { id: string; phone: string }, leadId: string, handoffAt: Date): Promise<void> {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, businessId }, select: { name: true, phone: true } });
  const phone = lead?.phone || `0${conv.phone.slice(3)}`;
  const name = lead && !isPlaceholderLeadName(lead.name) ? lead.name : phone;
  const t = watchdogAlertText({ name, phone, handoffAt });
  const url = `${appUrl()}/leads?lead=${leadId}`;

  const { createRacheliTask } = await import("@/lib/alldog/meta-leads/process");
  await createRacheliTask(businessId, leadId, {
    title: `${META_WATCHDOG_TASK_PREFIX} — לחזור ל${name}`,
    description: [t.who, t.details, "השיחה בוואטסאפ: כרטיס הליד → וואטסאפ עם הבוט."].join("\n"),
    priority: "HIGH",
  }).catch((e) => console.error(`${LOG} task failed:`, e instanceof Error ? e.message : e));

  const { salesRepPhone } = voiceAgentSettings();
  const to = salesRepPhone ? toWhatsAppPhone(salesRepPhone) : null;
  if (to) {
    const { sendStaffAlert, leadAlertFields, isStaffAlertFallbackOn } = await import("@/lib/alldog/staff-alert");
    const extra = isStaffAlertFallbackOn() ? await leadAlertFields(businessId, leadId) : { problem: null, area: null, stage: null };
    const r = await sendStaffAlert({
      businessId,
      to,
      context: META_WATCHDOG_CONTEXT,
      alertKey: conv.id,
      fields: { type: META_WATCHDOG_TASK_PREFIX, name, phone, ...extra },
      sourceLabel: "לא טופל",
      content: { title: t.title, who: t.who, maskedWho: `${name} · ${maskPhone(phone)}`, details: t.details, url },
      // Flag ALLDOG_STAFF_ALERT_FALLBACK_ENABLED off → the chain as before.
      legacySteps: [
        { name: "petra_alldog_owner_alert", params: [t.title, t.who, t.details, url] },
        { name: "petra_lead_notification", params: [t.title, phone, t.details.slice(0, 200)] },
        { name: "petra_biz_lead_alert", params: [t.title, phone, t.details.slice(0, 200)] },
      ],
    });
    if (!r.success) console.error(`${LOG} WhatsApp to Racheli not sent — ${r.error || "unknown"}`);
  } else {
    console.warn(`${LOG} ALLDOG_SALES_REP_PHONE not set — Racheli gets the task only`);
  }

  if (isWatchdogOwnerCopyOn()) {
    const { notifyOwnerAllDog } = await import("@/lib/notify-owner");
    await notifyOwnerAllDog({ title: t.title, lines: [`${name} · ${maskPhone(phone)}`, t.details], url }).catch(() => {});
  }
  await addLeadCallLog(leadId, `[וואטסאפ · מעקב] ${t.details} — נשלחה התראה לרחלי${isWatchdogOwnerCopyOn() ? " ולאור" : ""}`).catch(() => {});
}

/** One pass (cron, every minute). */
export async function processMetaWatchdog(now: Date = new Date()): Promise<{ checked: number; alerted: number; skipped?: string }> {
  const out = { checked: 0, alerted: 0 };
  try {
    if (!isMetaBotRulesEnabled()) return { ...out, skipped: "disabled" };
    const businessId = allDogBusinessId();
    if (!businessId) return { ...out, skipped: "not_configured" };
    // Only Racheli's hours advance the clock → nothing can become due outside them.
    if (!isWithinRacheliHours(now, await holidayBlocks(businessId, now))) return { ...out, skipped: "outside_hours" };
    const convs = await prisma.waBotConversation.findMany({
      where: { businessId, status: "handoff", handoffAt: { gte: new Date(now.getTime() - META_WATCHDOG_LOOKBACK_MS), lte: new Date(now.getTime() - META_WATCHDOG_MS) } },
      orderBy: { handoffAt: "asc" },
      take: 50,
      select: { id: true, businessId: true, phone: true, leadId: true, handoffAt: true, lastHumanAt: true },
    });
    for (const conv of convs) {
      out.checked++;
      if (!conv.handoffAt || !conv.leadId) continue;
      if (!(await isMetaConversation(conv))) continue; // an open Meta lead only
      const alerted = !!(await prisma.waBotMessage.findFirst({ where: { conversationId: conv.id, role: "system", kind: META_WATCHDOG_KIND }, select: { id: true } }));
      if (alerted) continue;
      const handled = await wasHandled(conv, conv.leadId, conv.handoffAt);
      const test = await isTestLead(businessId, conv.leadId);
      const holidays = await prisma.availabilityBlock
        .findMany({ where: { businessId, userId: null, startAt: { lte: now }, endAt: { gt: conv.handoffAt } }, select: { startAt: true, endAt: true, reason: true }, take: 20 })
        .catch(() => []);
      if (!watchdogDue({ handoffAt: conv.handoffAt, now, handled, alerted, test, holidays })) continue;
      if (!(await claimOnce(`alldog-meta-watchdog:${conv.id}`, 7 * 24 * 60 * 60))) continue;
      await prisma.waBotMessage.create({ data: { conversationId: conv.id, role: "system", kind: META_WATCHDOG_KIND, text: `התראה: לא טופל 3 שעות עבודה (${now.toISOString()})` } });
      await alert(businessId, conv, conv.leadId, conv.handoffAt);
      out.alerted++;
      console.log(`${LOG} ${maskPhone(conv.phone)}: alert sent`);
    }
  } catch (err) {
    console.error(`${LOG} failed:`, err instanceof Error ? err.message : err);
  }
  return out;
}
