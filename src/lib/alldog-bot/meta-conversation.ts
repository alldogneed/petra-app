/**
 * "Meta lead" = an OPEN lead linked from a Meta LeadIntake (created OR merged into an existing lead) —
 * never Lead.source and never the first-template row (a late / existing-customer lead has none).
 * Shared by part 1 (bot rules), part 3 ("אני מטפלת") and part 4 (watchdog).
 */
import prisma from "@/lib/prisma";
import { META_LEAD_PROVIDER } from "@/lib/alldog/meta-leads/rules";
import { findLeadByPhone } from "@/lib/alldog/leads";

export async function isMetaLead(businessId: string, leadId: string | null | undefined): Promise<boolean> {
  if (!leadId) return false;
  const row = await prisma.leadIntake.findFirst({ where: { businessId, provider: META_LEAD_PROVIDER, leadId }, select: { id: true } });
  if (!row) return false;
  // A CLOSED Meta lead (won / lost stage) is not a Meta lead any more (Or, 5.12): a customer who comes
  // back later — through the website or straight to WhatsApp — gets the regular rules.
  const lead = await prisma.lead.findFirst({ where: { id: leadId, businessId }, select: { stage: true } });
  if (!lead) return false;
  // By stage id only (old leads may point at another business's stage — see resolveLeadForContact).
  const stage = await prisma.leadStage.findFirst({ where: { id: lead.stage }, select: { isWon: true, isLost: true } });
  return !(stage?.isWon || stage?.isLost);
}

/** The conversation's lead (its link, else the phone's active lead) came from a Meta form. */
export async function isMetaConversation(conv: { businessId: string; phone: string; leadId?: string | null }): Promise<boolean> {
  if (await isMetaLead(conv.businessId, conv.leadId)) return true;
  const active = await findLeadByPhone(conv.businessId, conv.phone).catch(() => null);
  return !!active && active.id !== conv.leadId && (await isMetaLead(conv.businessId, active.id));
}

/** Meta conversation AND the part-1 flag on. Never throws (false on a DB error). */
export async function metaRulesApply(conv: { businessId: string; phone: string; leadId?: string | null }): Promise<boolean> {
  const { isMetaBotRulesEnabled } = await import("@/lib/alldog-bot/meta-rules");
  if (!isMetaBotRulesEnabled()) return false;
  return isMetaConversation(conv).catch(() => false);
}

/** "בהקדם" / "אחרי השבת" / "אחרי החג" now (holiday = a "חג" block in the business calendar). */
export async function metaWhenNow(businessId: string, now: Date = new Date()): Promise<import("@/lib/alldog-bot/meta-texts").MetaWhen> {
  const { metaWhen } = await import("@/lib/alldog-bot/meta-rules");
  return metaWhen(now, await holidayBlocks(businessId, now));
}

export async function holidayBlocks(businessId: string, now: Date = new Date()) {
  return prisma.availabilityBlock
    .findMany({ where: { businessId, userId: null, startAt: { lte: now }, endAt: { gt: now } }, select: { startAt: true, endAt: true, reason: true }, take: 5 })
    .catch(() => []);
}

/** Msg #8 goes out once per conversation: a persistent system row is the marker (no TTL, no new column). */
export const META_AFTER_HOURS_MARKER_KIND = "meta_after_hours_sent";
