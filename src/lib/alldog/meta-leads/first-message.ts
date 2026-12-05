/**
 * AllDog — the first WhatsApp to a Meta Lead Ads lead, from the AllDog bot number.
 *
 *   processMetaIntakes() → scheduleMetaFirstMessage() → queue row (WaBotMessage role "system",
 *     kind meta_lead_pending, sendAt = now, or the end of quiet hours)
 *   /api/cron/alldog-meta-leads-poll (every minute) → processDueMetaFirstMessages()
 *     → re-check (flag / lead closed / answered call / live conversation / missed-call or form
 *       message in 24h) → sendTemplateSteps(meta_lead_first_contact → _basic) → bot copy + journal.
 *   Delivery status "failed" (AllDog webhook) → handleMetaLeadStatuses(): basic template once;
 *   basic failed too → task for Racheli "וואטסאפ נכשל".
 * Never throws out of the exported functions.
 */
import { Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import { maskPhone } from "@/lib/whatsapp-failure";
import { readEnv } from "@/lib/read-env";
import { allDogBusinessId } from "@/lib/alldog/config";
import { addLeadCallLog } from "@/lib/alldog/leads";
import { MISSED_CALL_KINDS, answeredSince, quietDeferral } from "@/lib/alldog/missed-call-rules";
import { holidayBlocks } from "@/lib/alldog/holidays";
import { FORM_LEAD_DEDUP_MS, FORM_LEAD_KINDS, conversationSkipReasonForForm, isAnsweredCallLog } from "@/lib/alldog/form-lead-rules";
import { META_LEAD_MESSAGE_KIND } from "@/lib/alldog/missed-call-labels";
import { isMetaLeadsEnabled } from "@/lib/alldog/meta-leads/rules";
import {
  META_FIRST_LANGUAGE,
  META_FIRST_TEMPLATES,
  isMetaLeadsWaEnabled,
  isMetaTestPhone,
  metaFirstSteps,
  metaSkipJournal,
  nextTemplateAfter,
} from "@/lib/alldog/meta-leads/process-rules";

const LOG = "[alldog-meta-wa]";

export const META_FIRST_KINDS = {
  pending: "meta_lead_pending",
  sending: "meta_lead_sending",
  sent: "meta_lead_sent",
  skipped: "meta_lead_skipped",
  failed: "meta_lead_failed",
  /** Delivery status said failed and the fallback is being / was handled. */
  statusHandled: "meta_lead_status_handled",
} as const;

/** "Answered call recently" = in the 24h before processing (a merged lead may be old). */
export const META_ANSWERED_LOOKBACK_MS = 24 * 60 * 60 * 1000;

interface MetaPayload {
  leadId: string;
  intakeId: string;
  sendAt: string;
  processedAt: string;
  mobile: string;
  firstName: string | null;
  problem: string | null;
  test: boolean;
  reason?: string;
  template?: string;
  wamid?: string;
  fallbackTemplate?: string;
  fallbackWamid?: string;
}

function botConfigured(): boolean {
  return !!readEnv("ALLDOG_WA_TOKEN") && !!readEnv("ALLDOG_WA_PHONE_NUMBER_ID");
}

const AUTO_SENT_KINDS = [FORM_LEAD_KINDS.sent, FORM_LEAD_KINDS.sending, META_FIRST_KINDS.sent, META_FIRST_KINDS.sending];

async function lastAt(conversationId: string, kinds: string[], exceptId?: string): Promise<Date | null> {
  const row = await prisma.waBotMessage.findFirst({
    where: {
      conversationId,
      role: "system",
      kind: { in: kinds },
      createdAt: { gte: new Date(Date.now() - FORM_LEAD_DEDUP_MS) },
      ...(exceptId ? { id: { not: exceptId } } : {}),
    },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  return row?.createdAt ?? null;
}

async function conversationReason(conv: { id: string; status: string; lastInboundAt: Date | null } | null, processedAt: Date, now: Date, exceptId?: string) {
  if (!conv) return null;
  return conversationSkipReasonForForm({
    conv,
    leadCreatedAt: processedAt,
    lastMissedCallAt: await lastAt(conv.id, [MISSED_CALL_KINDS.sent, MISSED_CALL_KINDS.sending], exceptId),
    lastFormLeadAt: await lastAt(conv.id, AUTO_SENT_KINDS, exceptId),
    now,
  });
}

export interface MetaFirstMessageInput {
  businessId: string;
  leadId: string;
  intakeId: string;
  /** "972…" */
  waId: string;
  mobile: string;
  firstName: string | null;
  problem: string | null;
  test: boolean;
  processedAt: Date;
}

export async function scheduleMetaFirstMessage(
  input: MetaFirstMessageInput,
): Promise<{ status: "scheduled" | "skipped" | "failed"; reason?: string; sendAt?: Date }> {
  try {
    if (input.businessId !== allDogBusinessId()) return { status: "skipped", reason: "not_alldog" };
    if (!isMetaLeadsWaEnabled() || !botConfigured()) return { status: "skipped", reason: "disabled" };
    const existing = await prisma.waBotConversation.findUnique({
      where: { businessId_phone: { businessId: input.businessId, phone: input.waId } },
      select: { id: true, status: true, lastInboundAt: true },
    });
    const reason = await conversationReason(existing, input.processedAt, new Date());
    if (reason) return { status: "skipped", reason };
    const conv = await prisma.waBotConversation.upsert({
      where: { businessId_phone: { businessId: input.businessId, phone: input.waId } },
      create: { businessId: input.businessId, phone: input.waId, leadId: input.leadId },
      update: { leadId: input.leadId },
      select: { id: true },
    });
    const now = new Date();
    // Test phones skip quiet hours / Shabbat (Or, 5.12); everyone else waits for the allowed window.
    const sendAt = isMetaTestPhone(input.mobile) ? now : (quietDeferral(null, now, await holidayBlocks(input.businessId, now)) ?? now);
    const payload: MetaPayload = {
      leadId: input.leadId,
      intakeId: input.intakeId,
      sendAt: sendAt.toISOString(),
      processedAt: input.processedAt.toISOString(),
      mobile: input.mobile,
      firstName: input.firstName,
      problem: input.problem,
      test: input.test,
    };
    try {
      await prisma.waBotMessage.create({
        data: { conversationId: conv.id, role: "system", kind: META_FIRST_KINDS.pending, text: JSON.stringify(payload), waMessageId: `meta-lead:${input.intakeId}` },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return { status: "skipped", reason: "already_scheduled" };
      throw err;
    }
    return { status: "scheduled", sendAt };
  } catch (err) {
    console.error(`${LOG} schedule failed:`, err instanceof Error ? err.message : err);
    return { status: "failed", reason: "error" };
  }
}

export async function sendMetaFirstMessage(rowId: string, now: Date = new Date()): Promise<{ status: "sent" | "skipped" | "failed" | "deferred"; reason?: string }> {
  // Atomic claim — two overlapping cron runs never send twice.
  const claimed = await prisma.waBotMessage.updateMany({ where: { id: rowId, kind: META_FIRST_KINDS.pending }, data: { kind: META_FIRST_KINDS.sending } });
  if (claimed.count === 0) return { status: "skipped", reason: "already_handled" };
  const row = await prisma.waBotMessage.findUnique({ where: { id: rowId }, select: { id: true, conversationId: true, text: true } });
  if (!row) return { status: "skipped", reason: "gone" };
  let payload: MetaPayload;
  try {
    payload = JSON.parse(row.text) as MetaPayload;
  } catch {
    await prisma.waBotMessage.update({ where: { id: rowId }, data: { kind: META_FIRST_KINDS.failed } });
    return { status: "failed", reason: "bad_payload" };
  }
  const finish = async (kind: string, extra: Partial<MetaPayload> = {}) => {
    await prisma.waBotMessage.update({ where: { id: rowId }, data: { kind, text: JSON.stringify({ ...payload, ...extra }) } });
  };
  const cancel = async (reason: string) => {
    await finish(META_FIRST_KINDS.skipped, { reason });
    console.log(`${LOG} lead ${payload.leadId} (${maskPhone(payload.mobile)}): skipped — ${reason}`);
    if (reason !== "lead_gone") await addLeadCallLog(payload.leadId, metaSkipJournal(reason)).catch(() => {});
    return { status: "skipped" as const, reason };
  };
  try {
    const conv = await prisma.waBotConversation.findUnique({ where: { id: row.conversationId }, select: { id: true, businessId: true, phone: true, status: true, lastInboundAt: true } });
    if (!conv) return cancel("conversation_gone");
    if (!isMetaLeadsEnabled() || !isMetaLeadsWaEnabled() || !botConfigured()) return cancel("disabled");
    const lead = await prisma.lead.findFirst({ where: { id: payload.leadId, businessId: conv.businessId }, select: { id: true, stage: true, firstBotMessageAt: true } });
    if (!lead) return cancel("lead_gone");
    const stage = await prisma.leadStage.findFirst({ where: { id: lead.stage, businessId: conv.businessId }, select: { isWon: true, isLost: true } });
    if (stage?.isWon || stage?.isLost) return cancel("lead_closed");
    const processedAt = new Date(payload.processedAt);
    const since = new Date(processedAt.getTime() - META_ANSWERED_LOOKBACK_MS);
    const logs = await prisma.callLog.findMany({ where: { leadId: lead.id, createdAt: { gte: since } }, select: { type: true, summary: true } });
    if (logs.some(isAnsweredCallLog)) return cancel("answered_call");
    const convReason = await conversationReason(conv, processedAt, now, rowId);
    if (convReason) return cancel(convReason);
    try {
      const { getCalls } = await import("@/lib/paycall");
      const calls = await getCalls({ fromDate: new Date(since.getTime() - 24 * 60 * 60 * 1000), toDate: new Date(now.getTime() + 24 * 60 * 60 * 1000), limit: 200 });
      if (answeredSince(calls, payload.mobile, since)) return cancel("answered_call");
    } catch {
      // PayCall unavailable → the message still goes out (same as the website form flow).
    }
    const deferTo = isMetaTestPhone(payload.mobile) ? null : quietDeferral(null, now, await holidayBlocks(conv.businessId, now));
    if (deferTo) {
      await prisma.waBotMessage.update({ where: { id: rowId }, data: { kind: META_FIRST_KINDS.pending, text: JSON.stringify({ ...payload, sendAt: deferTo.toISOString() }) } });
      return { status: "deferred", reason: deferTo.toISOString() };
    }

    const { sendTemplateSteps } = await import("@/lib/alldog-bot/wa");
    const sent = await sendTemplateSteps(conv.phone, metaFirstSteps(payload.firstName, payload.problem), META_FIRST_LANGUAGE);
    if (!sent) {
      // sendTemplateSteps already alerted Or (wa_send) — the lead still needs a person.
      await finish(META_FIRST_KINDS.failed, { reason: "send_failed" });
      await whatsappFailedTask(conv.businessId, lead.id, payload, "השליחה נכשלה");
      return { status: "failed", reason: "send_failed" };
    }
    await prisma.waBotMessage.create({
      data: { conversationId: conv.id, role: "assistant", kind: META_LEAD_MESSAGE_KIND, text: sent.step.text, waMessageId: sent.wamid },
    });
    await finish(META_FIRST_KINDS.sent, {
      template: sent.step.name,
      wamid: sent.wamid,
      ...(sent.fellBackFrom.length ? { reason: `fallback from ${sent.fellBackFrom.join(",")}` } : {}),
    });
    if (!lead.firstBotMessageAt) await prisma.lead.update({ where: { id: lead.id }, data: { firstBotMessageAt: now } });
    await addLeadCallLog(lead.id, `[וואטסאפ · אוטומטי] נשלחה הודעת וואטסאפ אוטומטית · מקור: טופס מודעת מטה · תבנית ${sent.step.name}`);
    return { status: "sent" };
  } catch (err) {
    await finish(META_FIRST_KINDS.failed, { reason: "error" }).catch(() => {});
    const { alertAllDogFailure } = await import("@/lib/alldog/failure-alerts");
    await alertAllDogFailure({ kind: "wa_send", error: err, detail: "וואטסאפ ראשון לליד ממטה", phone: payload.mobile, leadId: payload.leadId });
    return { status: "failed", reason: "error" };
  }
}

/** "וואטסאפ נכשל" → a person calls. Never for test leads. */
async function whatsappFailedTask(businessId: string, leadId: string, payload: Pick<MetaPayload, "test">, why: string) {
  if (payload.test) return;
  await addLeadCallLog(leadId, `[מטה · טופס] וואטסאפ נכשל (${why}) — לחזור טלפונית`);
  const { createRacheliTask } = await import("@/lib/alldog/meta-leads/process");
  await createRacheliTask(businessId, leadId, { title: "ליד ממטה — וואטסאפ נכשל, לחזור טלפונית", priority: "URGENT" });
}

export async function processDueMetaFirstMessages(opts: { limit: number } = { limit: 20 }) {
  const out = { due: 0, sent: 0, skipped: 0, failed: 0, deferred: 0 };
  try {
    const now = new Date();
    const rows = await prisma.waBotMessage.findMany({
      where: { role: "system", kind: META_FIRST_KINDS.pending },
      orderBy: { createdAt: "asc" },
      take: 100,
      select: { id: true, text: true },
    });
    const due = rows
      .filter((r) => {
        try {
          return new Date((JSON.parse(r.text) as MetaPayload).sendAt).getTime() <= now.getTime();
        } catch {
          return true;
        }
      })
      .slice(0, opts.limit);
    out.due = due.length;
    for (const r of due) {
      const res = await sendMetaFirstMessage(r.id, now);
      out[res.status]++;
    }
  } catch (err) {
    console.error(`${LOG} process failed:`, err instanceof Error ? err.message : err);
  }
  return out;
}

interface WaStatus {
  id?: string;
  status?: string;
  recipient_id?: string;
  errors?: Array<{ code?: number; title?: string }>;
}

/** Delivery statuses of the AllDog number: only "failed" on a Meta first message matters here. */
export function failedStatuses(body: unknown, phoneNumberId: string): WaStatus[] {
  const out: WaStatus[] = [];
  const entries = (body as { entry?: Array<{ changes?: Array<{ value?: { metadata?: { phone_number_id?: string }; statuses?: WaStatus[] } }> }> })?.entry ?? [];
  for (const e of entries) {
    for (const c of e.changes ?? []) {
      const v = c.value;
      if (!v || v.metadata?.phone_number_id !== phoneNumberId) continue;
      for (const s of v.statuses ?? []) if (s?.status === "failed" && s.id) out.push(s);
    }
  }
  return out;
}

/**
 * Failed delivery of a Meta first message: the full template → the basic one, once;
 * the basic one (first or fallback) → task for Racheli. Repeated statuses are no-ops.
 */
export async function handleMetaLeadStatuses(body: unknown, phoneNumberId: string): Promise<number> {
  let handled = 0;
  for (const s of failedStatuses(body, phoneNumberId)) {
    try {
      const copy = await prisma.waBotMessage.findUnique({ where: { waMessageId: s.id! }, select: { conversationId: true, kind: true } });
      if (!copy || copy.kind !== META_LEAD_MESSAGE_KIND) continue;
      const rows = await prisma.waBotMessage.findMany({
        where: { conversationId: copy.conversationId, role: "system", kind: { in: [META_FIRST_KINDS.sent, META_FIRST_KINDS.statusHandled] } },
        orderBy: { createdAt: "desc" },
        take: 10,
        select: { id: true, kind: true, text: true },
      });
      const row = rows.find((r) => {
        try {
          const p = JSON.parse(r.text) as MetaPayload;
          return p.wamid === s.id || p.fallbackWamid === s.id;
        } catch {
          return false;
        }
      });
      if (!row) continue;
      const payload = JSON.parse(row.text) as MetaPayload;
      const isFallback = payload.fallbackWamid === s.id;
      const conv = await prisma.waBotConversation.findUnique({ where: { id: copy.conversationId }, select: { businessId: true, phone: true } });
      if (!conv) continue;
      const code = s.errors?.[0]?.code;
      const next = !isFallback && payload.template ? nextTemplateAfter(payload.template) : null;
      if (next && row.kind === META_FIRST_KINDS.sent) {
        // Claim: one fallback per message even if Meta repeats the status.
        const claim = await prisma.waBotMessage.updateMany({ where: { id: row.id, kind: META_FIRST_KINDS.sent }, data: { kind: META_FIRST_KINDS.statusHandled } });
        if (!claim.count) continue;
        const { sendTemplateSteps } = await import("@/lib/alldog-bot/wa");
        const sent = await sendTemplateSteps(conv.phone, [next], META_FIRST_LANGUAGE);
        if (sent) {
          await prisma.waBotMessage.create({ data: { conversationId: copy.conversationId, role: "assistant", kind: META_LEAD_MESSAGE_KIND, text: sent.step.text, waMessageId: sent.wamid } });
          await prisma.waBotMessage.update({ where: { id: row.id }, data: { text: JSON.stringify({ ...payload, fallbackTemplate: next.name, fallbackWamid: sent.wamid }) } });
          await addLeadCallLog(payload.leadId, `[וואטסאפ · אוטומטי] התבנית ${payload.template} לא נמסרה (${code ?? "?"}) — נשלחה ${next.name}`);
        } else {
          await whatsappFailedTask(conv.businessId, payload.leadId, payload, `גם ${next.name} נכשלה`);
        }
        handled++;
        continue;
      }
      // The basic template (first send or fallback) failed → a person. Once per wamid.
      const marker = await prisma.waBotMessage.updateMany({
        where: { id: row.id, kind: { in: [META_FIRST_KINDS.sent, META_FIRST_KINDS.statusHandled] }, NOT: { text: { contains: `"finalFailed":"${s.id}"` } } },
        data: { kind: META_FIRST_KINDS.statusHandled, text: JSON.stringify({ ...payload, finalFailed: s.id }) },
      });
      if (!marker.count) continue;
      await whatsappFailedTask(conv.businessId, payload.leadId, payload, `${isFallback ? payload.fallbackTemplate : payload.template ?? META_FIRST_TEMPLATES.basic.name} לא נמסרה (${code ?? "?"})`);
      handled++;
    } catch (err) {
      console.error(`${LOG} status handling failed:`, err instanceof Error ? err.message : err);
    }
  }
  return handled;
}
