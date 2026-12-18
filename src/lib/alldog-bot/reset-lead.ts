/**
 * Or (5.12.2026): "#reset" from the test phone also closes that phone's active lead, so the next
 * test starts from a clean slate (no old pet notes making the bot think nothing is missing, no
 * leftover tasks for Racheli). Only ever reached from isResetCommand (TEST_RESET_PHONE).
 */
import prisma from "@/lib/prisma";
import { addLeadCallLog, findLeadByPhone } from "@/lib/alldog/leads";
import { TEST_RESET_PHONE, localIsraeliPhone } from "@/lib/alldog-bot/handoff";

export const RESET_LOST_STAGE_NAME = "לא רלוונטי";
export const RESET_NOTE = "reset בדיקה";

export type ResetLeadResult = { status: "closed"; leadId: string; tasksCanceled: number } | { status: "no_lead" | "not_test_phone" | "no_lost_stage" };

export async function closeTestLeadOnReset(businessId: string, phone: string): Promise<ResetLeadResult> {
  if (localIsraeliPhone(phone) !== TEST_RESET_PHONE) return { status: "not_test_phone" };
  const lead = await findLeadByPhone(businessId, phone);
  if (!lead) return { status: "no_lead" };
  const lost =
    (await prisma.leadStage.findFirst({ where: { businessId, isLost: true, name: RESET_LOST_STAGE_NAME }, select: { id: true } })) ??
    (await prisma.leadStage.findFirst({ where: { businessId, isLost: true }, orderBy: { sortOrder: "asc" }, select: { id: true } }));
  if (!lost) return { status: "no_lost_stage" };
  const { updateLead } = await import("@/services/clients");
  const current = await prisma.lead.findFirst({ where: { id: lead.id, businessId }, select: { stage: true } });
  await updateLead(businessId, prisma, lead.id, {
    stage: lost.id,
    lostReasonCode: "NOT_RELEVANT",
    lostReasonText: RESET_NOTE,
    previousStageId: current?.stage ?? null,
  });
  // updateLead cancels the LEADS follow-ups; the bot / Meta tasks of a test lead go too.
  const tasks = await prisma.task.updateMany({
    where: { businessId, relatedEntityType: "LEAD", relatedEntityId: lead.id, status: { in: ["OPEN", "IN_PROGRESS"] } },
    data: { status: "CANCELED" },
  });
  await addLeadCallLog(lead.id, `${RESET_NOTE} — הליד נסגר כ"${RESET_LOST_STAGE_NAME}" אחרי #reset מטלפון הבדיקה`);
  return { status: "closed", leadId: lead.id, tasksCanceled: tasks.count };
}
