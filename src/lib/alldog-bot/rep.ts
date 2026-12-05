/**
 * AllDog WhatsApp bot — the rep's side, from the lead card in Petra.
 *   getBotConversationForLead()  → the conversation + last messages (null = no bot chat / not AllDog)
 *   sendRepMessage()             → free text through the bot number (24h window), stored as role "human";
 *                                  the conversation is (or stays) in handoff, auto-resume counts from now
 *   resumeBot()                  → "החזר לבוט": handoff → active
 *   takeConversation()           → part 3 "אני מטפלת" (Meta leads, ALLDOG_META_BOT_RULES_ENABLED only):
 *                                  handoff + bot silent, queued first message cancelled, journal, the
 *                                  lead's open tasks assigned to the clicker. Nothing is sent to the customer.
 * AllDog only (ALLDOG_BUSINESS_ID + ALLDOG_WA_BOT_ENABLED); every query is scoped by businessId.
 */
import { CLOSED_PARTIAL_STATUS } from "@/lib/alldog-bot/nudge-rules";
import { displayMissedCallMessage } from "@/lib/alldog/missed-call-rules";
import prisma from "@/lib/prisma";
import { allDogBusinessId, isWaBotEnabled } from "@/lib/alldog/config";
import { addLeadCallLog } from "@/lib/alldog/leads";
import { isWithin24hWindow } from "@/lib/alldog-bot/logic";
import { autoResumeAt, localIsraeliPhone } from "@/lib/alldog-bot/handoff";
import { sendText } from "@/lib/alldog-bot/wa";
import { ServiceError } from "@/services/types";

export const REP_MESSAGE_MAX = 2000;

export function isBotInboxBusiness(businessId: string): boolean {
  return isWaBotEnabled() && allDogBusinessId() === businessId;
}

export async function findConversation(businessId: string, leadId: string) {
  if (!isBotInboxBusiness(businessId)) return null;
  const lead = await prisma.lead.findFirst({ where: { id: leadId, businessId }, select: { id: true, phone: true } });
  if (!lead) return null;
  const byLead = await prisma.waBotConversation.findFirst({ where: { businessId, leadId }, orderBy: { lastInboundAt: "desc" } });
  if (byLead) return byLead;
  // Conversation that never got linked (e.g. after #reset): match on the phone.
  const local = lead.phone ? localIsraeliPhone(lead.phone) : "";
  if (!/^0\d{8,9}$/.test(local)) return null;
  return prisma.waBotConversation.findFirst({ where: { businessId, phone: `972${local.slice(1)}` } });
}

export interface BotConversationView {
  id: string;
  status: string;
  canReply: boolean;
  lastInboundAt: string | null;
  autoResumeAt: string | null;
  /** Part 3: the "אני מטפלת" button is shown (flag on + Meta lead + not taken yet + not stopped). */
  canTake: boolean;
  /** Part 3: who clicked "אני מטפלת" (null = nobody yet). */
  takenBy: string | null;
  messages: Array<{ id: string; role: string; kind: string; text: string; createdAt: string; mediaUrl?: string | null }>;
}

/**
 * Item 39: a photo / video / file the customer sent, for the rep — downloaded from Meta on demand
 * (no copy is stored; Meta keeps media ~30 days). Null = not this lead's / no media / expired.
 */
export async function getBotMediaForLead(
  businessId: string,
  leadId: string,
  messageId: string
): Promise<{ data: ArrayBuffer; contentType: string } | null> {
  const conv = await findConversation(businessId, leadId);
  if (!conv) return null;
  const msg = await prisma.waBotMessage.findFirst({ where: { id: messageId, conversationId: conv.id, role: "user" }, select: { id: true } });
  if (!msg) return null;
  const { mediaRefsFor } = await import("@/lib/alldog-bot/images");
  const ref = (await mediaRefsFor(conv.id, [msg.id])).get(msg.id);
  if (!ref) return null;
  const { downloadMedia } = await import("@/lib/alldog-bot/wa");
  return downloadMedia(ref.mediaId);
}

export async function getBotConversationForLead(businessId: string, leadId: string): Promise<BotConversationView | null> {
  const conv = await findConversation(businessId, leadId);
  if (!conv) return null;
  const rows = await prisma.waBotMessage.findMany({
    where: { conversationId: conv.id, role: { not: "system" } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 60,
    select: { id: true, role: true, kind: true, text: true, createdAt: true },
  });
  // Item 39: photos / files open through the authenticated media route.
  const { mediaRefsFor } = await import("@/lib/alldog-bot/images");
  const mediaIds = rows.filter((r) => r.role === "user" && (r.kind === "image" || r.kind === "media")).map((r) => r.id);
  const refs = await mediaRefsFor(conv.id, mediaIds);
  const { metaRulesApply } = await import("@/lib/alldog-bot/meta-conversation");
  const meta = await metaRulesApply(conv);
  // Part 1: a Meta conversation never goes back to the bot on its own → no auto-resume time shown.
  const resume = meta ? null : autoResumeAt(conv);
  const take = await takeState(conv, meta);
  return {
    id: conv.id,
    status: conv.status,
    canReply: isWithin24hWindow(conv.lastInboundAt),
    lastInboundAt: conv.lastInboundAt?.toISOString() ?? null,
    autoResumeAt: resume && resume.getTime() > 0 ? resume.toISOString() : null,
    canTake: take.canTake,
    takenBy: take.takenBy,
    // Item 32: our missed-call template shows as the text the customer got (legacy copies included).
    messages: rows.reverse().map((r) => ({
      ...displayMissedCallMessage(r),
      createdAt: r.createdAt.toISOString(),
      mediaUrl: refs.has(r.id) ? `/api/leads/${leadId}/whatsapp-bot/media/${r.id}` : null,
    })),
  };
}

export async function sendRepMessage(businessId: string, leadId: string, rawText: string): Promise<void> {
  const text = rawText.replace(/\r/g, "").trim();
  if (!text) throw new ServiceError("ההודעה ריקה", "VALIDATION");
  if (text.length > REP_MESSAGE_MAX) throw new ServiceError(`ההודעה ארוכה מדי (עד ${REP_MESSAGE_MAX} תווים)`, "VALIDATION");
  const conv = await findConversation(businessId, leadId);
  if (!conv) throw new ServiceError("אין שיחת וואטסאפ עם הבוט לליד הזה", "NOT_FOUND");
  if (conv.status === "stopped") throw new ServiceError("הלקוח ביקש להפסיק לקבל הודעות", "CONFLICT");
  if (!isWithin24hWindow(conv.lastInboundAt)) {
    throw new ServiceError("עברו 24 שעות מההודעה האחרונה של הלקוח — וואטסאפ לא מאפשר לשלוח טקסט חופשי. אפשר להתקשר.", "CONFLICT");
  }
  const wamid = await sendText(conv.phone, text);
  if (!wamid) throw new ServiceError("השליחה בוואטסאפ נכשלה", "EXTERNAL");
  const now = new Date();
  await prisma.waBotMessage.create({ data: { conversationId: conv.id, role: "human", text, waMessageId: wamid } });
  // A rep is talking now: the bot stays quiet; the 24h auto-resume counts from this reply.
  await prisma.waBotConversation.update({
    where: { id: conv.id },
    data: {
      lastHumanAt: now,
      ...(conv.status === "active" || conv.status === CLOSED_PARTIAL_STATUS ? { status: "handoff", handoffAt: now, handoffNotifiedAt: now, handoffAckAt: null } : {}),
    },
  });
  if (conv.leadId) await addLeadCallLog(conv.leadId, `[וואטסאפ · נציגה] ${text}`).catch(() => {});
}

export async function resumeBot(businessId: string, leadId: string): Promise<void> {
  const conv = await findConversation(businessId, leadId);
  if (!conv) throw new ServiceError("אין שיחת וואטסאפ עם הבוט לליד הזה", "NOT_FOUND");
  if (conv.status !== "handoff") throw new ServiceError("השיחה לא אצל נציגה", "CONFLICT");
  await prisma.waBotConversation.updateMany({
    where: { id: conv.id, businessId, status: "handoff" },
    data: { status: "active", resumedAt: new Date() },
  });
  // Part 3: "החזר לבוט" ends an "אני מטפלת" — the button can be used again on the next handoff.
  await prisma.waBotMessage
    .updateMany({ where: { conversationId: conv.id, role: "system", kind: META_REP_TOOK_KIND }, data: { kind: `${META_REP_TOOK_KIND}_ended` } })
    .catch(() => {});
  if (conv.leadId) await addLeadCallLog(conv.leadId, "[וואטסאפ · בוט] הוחזר לבוט מכרטיס הליד").catch(() => {});
}

/** Part 3 marker: a persistent system row (no new column) holding who took the conversation. */
export const META_REP_TOOK_KIND = "meta_rep_took";

async function takeState(conv: { id: string; status: string }, meta: boolean): Promise<{ canTake: boolean; takenBy: string | null }> {
  if (!meta) return { canTake: false, takenBy: null };
  const took = await prisma.waBotMessage.findFirst({
    where: { conversationId: conv.id, role: "system", kind: META_REP_TOOK_KIND },
    orderBy: { createdAt: "asc" },
    select: { text: true },
  });
  if (took) return { canTake: false, takenBy: took.text || "נציגה" };
  return { canTake: conv.status !== "stopped", takenBy: null };
}

/**
 * Part 3 "אני מטפלת" (Or, 5.12): a rep takes a Meta lead's WhatsApp conversation.
 * Only with ALLDOG_META_BOT_RULES_ENABLED and only for a Meta lead (created or merged — LeadIntake link).
 * Idempotent: a second click (by anyone) changes nothing. Never sends anything to the customer.
 */
export async function takeConversation(businessId: string, leadId: string, by: { userId: string; name: string }): Promise<void> {
  const conv = await findConversation(businessId, leadId);
  if (!conv) throw new ServiceError("אין שיחת וואטסאפ עם הבוט לליד הזה", "NOT_FOUND");
  const { metaRulesApply } = await import("@/lib/alldog-bot/meta-conversation");
  if (!(await metaRulesApply(conv))) throw new ServiceError("הכפתור זמין רק ללידים ממטה", "CONFLICT");
  if (conv.status === "stopped") throw new ServiceError("הלקוח ביקש להפסיק לקבל הודעות", "CONFLICT");
  const { claimOnce } = await import("@/lib/rate-limit");
  if (!(await claimOnce(`alldog-meta-take:${conv.id}`, 60))) return; // a double click
  const already = await prisma.waBotMessage.findFirst({ where: { conversationId: conv.id, role: "system", kind: META_REP_TOOK_KIND }, select: { id: true } });
  if (already) return;
  const name = by.name.trim().slice(0, 80) || "נציגה";
  const now = new Date();
  // Handoff first (the marker after it: a failed update never leaves "taken" with the bot still live).
  // Handoff = the bot is fully silent for a Meta lead (part 1); no first message, no nudges, and the
  // form-lead / missed-call queues skip a handoff conversation at send time.
  if (conv.status !== "handoff") {
    await prisma.waBotConversation.updateMany({
      where: { id: conv.id, businessId, status: { not: "stopped" } },
      data: { status: "handoff", handoffAt: now, handoffNotifiedAt: now, handoffAckAt: null },
    });
  }
  await prisma.waBotMessage.create({ data: { conversationId: conv.id, role: "system", kind: META_REP_TOOK_KIND, text: name } });
  // The queued first template (not sent yet) is cancelled.
  const { META_FIRST_KINDS } = await import("@/lib/alldog/meta-leads/first-message");
  const pending = await prisma.waBotMessage.findMany({ where: { conversationId: conv.id, role: "system", kind: META_FIRST_KINDS.pending }, select: { id: true, text: true } });
  for (const row of pending) {
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(row.text) as Record<string, unknown>;
    } catch {
      // keep the row's old text out — it is cancelled either way
    }
    await prisma.waBotMessage.updateMany({
      where: { id: row.id, kind: META_FIRST_KINDS.pending },
      data: { kind: META_FIRST_KINDS.skipped, text: JSON.stringify({ ...payload, reason: "rep_took" }) },
    });
  }
  const targetLeadId = conv.leadId ?? leadId;
  // Lead has no assignee field → the lead's open tasks go to the rep who took it.
  const moved = await prisma.task.updateMany({
    where: { businessId, relatedEntityType: "LEAD", relatedEntityId: targetLeadId, status: { in: ["OPEN", "IN_PROGRESS"] } },
    data: { assigneeUserId: by.userId },
  });
  const parts = [`[וואטסאפ] ${name} לחצה "אני מטפלת" — הבוט לא יענה יותר בשיחה הזו`];
  if (pending.length) parts.push("ההודעה הראשונה שחיכתה לשליחה בוטלה");
  if (moved.count) parts.push(`${moved.count} משימות פתוחות הועברו אליה`);
  await addLeadCallLog(targetLeadId, parts.join(" · ")).catch(() => {});
}
