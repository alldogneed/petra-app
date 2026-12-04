/**
 * AllDog — processes stored Meta Lead Ads intake rows (LeadIntake "received") into Petra leads.
 * Rules: process-rules.ts. First WhatsApp: first-message.ts. Runs from the poll cron every minute.
 *
 * Concurrency: each row is claimed with one conditional UPDATE (status + attempts must still match),
 * so two overlapping runs never create two leads or schedule two messages. The first-message queue
 * row is also unique per intake (waMessageId "meta-lead:<intakeId>").
 * Failures: the row goes to "failed" and is retried by the next runs; after the 3rd failed attempt
 * Or gets an alert and Racheli a task with the lead's details, so no lead disappears.
 */
import { Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import { allDogBusinessId, voiceAgentSettings } from "@/lib/alldog/config";
import { addLeadCallLog, createLeadTask, resolveLeadForContact, upsertLeadFromContact } from "@/lib/alldog/leads";
import { israeliMobile, toWaId } from "@/lib/alldog/missed-call-rules";
import { firstNameOf } from "@/lib/alldog/form-lead-rules";
import { META_LEAD_PROVIDER, LEAD_INTAKE_STATUS, isMetaLeadsEnabled } from "@/lib/alldog/meta-leads/rules";
import type { ParsedMetaAnswers } from "@/lib/alldog/meta-leads/fields";
import {
  META_LEAD_SOURCE,
  META_PROCESS_MAX_ATTEMPTS,
  META_PROCESSING_STATUS,
  META_TEST_LEAD_SOURCE,
  decideMetaLead,
  isClaimable,
  isMetaLeadsWaEnabled,
  metaAttribution,
  metaJournalText,
  metaLeadName,
  type MetaDecision,
} from "@/lib/alldog/meta-leads/process-rules";

const LOG = "[alldog-meta-process]";

interface IntakeRow {
  id: string;
  businessId: string;
  externalId: string;
  status: string;
  attempts: number;
  updatedAt: Date;
  sourceCreatedAt: Date | null;
  answersJson: Prisma.JsonValue;
  consentGiven: boolean | null;
  isTest: boolean;
  testPhone: boolean;
  campaignId: string | null;
  leadId: string | null;
}

function answersOf(row: IntakeRow): { parsed: ParsedMetaAnswers | null; isOrganic: boolean | null } {
  const a = (row.answersJson ?? {}) as { parsed?: ParsedMetaAnswers; isOrganic?: boolean | null };
  return { parsed: a.parsed ?? null, isOrganic: typeof a.isOrganic === "boolean" ? a.isOrganic : null };
}

/** A lead task, assigned to Racheli when ALLDOG_SALES_REP_USER_ID is set. */
export async function createRacheliTask(businessId: string, leadId: string, t: { title: string; description?: string; priority: "HIGH" | "URGENT" }) {
  const task = await createLeadTask(businessId, leadId, t);
  const rep = voiceAgentSettings().salesRepUserId;
  if (rep) await prisma.task.update({ where: { id: task.id }, data: { assigneeUserId: rep } }).catch(() => {});
  return task;
}

/** Claim one row atomically. False → another run has it (or it changed). */
async function claim(row: IntakeRow): Promise<boolean> {
  const r = await prisma.leadIntake.updateMany({
    where: { id: row.id, status: row.status, attempts: row.attempts },
    data: { status: META_PROCESSING_STATUS, attempts: { increment: 1 } },
  });
  return r.count === 1;
}

async function processOne(row: IntakeRow, now: Date): Promise<"created" | "merged"> {
  const { parsed, isOrganic } = answersOf(row);
  if (!parsed) throw new Error("no_answers");
  const rawPhone = parsed.phone?.trim() || null;
  const mobile = israeliMobile(rawPhone);
  const lookupPhone = mobile ?? rawPhone;
  const businessId = row.businessId;

  const active = lookupPhone ? (await resolveLeadForContact(businessId, lookupPhone, now)).active : null;
  const customer = lookupPhone && !active
    ? ((await import("@/services/clients")).findCustomersByPhone(businessId, prisma, lookupPhone).catch(() => []) as Promise<Array<{ id: string }>>)
    : Promise.resolve([] as Array<{ id: string }>);
  const existingCustomerId = (await customer)[0]?.id ?? null;

  const decision = decideMetaLead({
    isTest: row.isTest,
    testPhone: row.testPhone,
    mobile,
    consentGiven: row.consentGiven,
    sourceCreatedAt: row.sourceCreatedAt,
    processedAt: now,
    existingCustomerId,
    hasActiveLead: !!active,
    waEnabled: isMetaLeadsWaEnabled(),
  });
  const source = decision.test ? META_TEST_LEAD_SOURCE : META_LEAD_SOURCE;
  const name = metaLeadName(parsed.fullName, decision.test);
  const attribution = metaAttribution(isOrganic, row.campaignId);
  const facts = { area: parsed.area, problem: parsed.problem, startTimeframe: parsed.startTimeframe };

  let leadId: string;
  let created: boolean;
  if (row.leadId) {
    // A retry after the lead was already made (a later step failed): only the remaining steps run.
    return retryAfterLead(row, row.leadId, decision, parsed, mobile, now);
  }
  if (lookupPhone) {
    ({ leadId, created } = await upsertLeadFromContact({
      businessId,
      phone: lookupPhone,
      name,
      placeholderName: metaLeadName(null, decision.test),
      source,
      attribution,
    }));
  } else {
    // No phone at all (should not happen — the form requires it): a lead anyway, never matched by phone.
    const { createLead } = await import("@/services/clients");
    const { getFirstLeadStageId } = await import("@/lib/lead-stages");
    const { lead } = await createLead(businessId, prisma, { name, phone: null, source, stage: await getFirstLeadStageId(businessId), attribution });
    leadId = lead.id;
    created = true;
  }
  // Link the intake row right away: a crash after this point never creates a second lead.
  await prisma.leadIntake.update({ where: { id: row.id }, data: { leadId } });

  // The form's answers: set on a new lead, fill only empty fields on a merged one.
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { area: true, problem: true, startTimeframe: true } });
  const patch: Prisma.LeadUpdateInput = {};
  if (facts.area && (created || !lead?.area)) patch.area = facts.area;
  if (facts.problem && (created || !lead?.problem)) patch.problem = facts.problem;
  if (facts.startTimeframe && (created || !lead?.startTimeframe)) patch.startTimeframe = facts.startTimeframe;
  if (Object.keys(patch).length) await prisma.lead.update({ where: { id: leadId }, data: patch });

  await addLeadCallLog(leadId, metaJournalText(facts, { at: row.sourceCreatedAt ?? now, late: decision.late, noWaReason: decision.noWaReason, test: decision.test }));

  if (created && decision.task) {
    await createRacheliTask(businessId, leadId, {
      title: decision.task.title,
      description: [parsed.fullName, rawPhone, facts.area, facts.problem, facts.startTimeframe].filter(Boolean).join(" · ") || undefined,
      priority: decision.task.priority,
    });
  }

  await scheduleIfAllowed(row, leadId, decision, parsed, mobile, now);
  return created ? "created" : "merged";
}

async function scheduleIfAllowed(row: IntakeRow, leadId: string, decision: MetaDecision, parsed: ParsedMetaAnswers, mobile: string | null, now: Date) {
  if (decision.noWaReason || !mobile) return;
  const { scheduleMetaFirstMessage } = await import("@/lib/alldog/meta-leads/first-message");
  const s = await scheduleMetaFirstMessage({
    businessId: row.businessId,
    leadId,
    intakeId: row.id,
    waId: toWaId(mobile),
    mobile,
    firstName: firstNameOf(parsed.fullName),
    problem: parsed.problem,
    test: decision.test,
    processedAt: now,
  });
  if (s.status === "failed") throw new Error("schedule_failed");
  if (s.status === "skipped") console.log(`${LOG} intake ${row.externalId}: first message skipped — ${s.reason}`);
}

async function retryAfterLead(row: IntakeRow, leadId: string, decision: MetaDecision, parsed: ParsedMetaAnswers, mobile: string | null, now: Date): Promise<"created" | "merged"> {
  await scheduleIfAllowed(row, leadId, decision, parsed, mobile, now);
  return decision.action === "create" ? "created" : "merged";
}

async function giveUp(row: IntakeRow, error: string) {
  const { parsed } = answersOf(row);
  const details = [parsed?.fullName, parsed?.phone, parsed?.area, parsed?.problem, parsed?.startTimeframe].filter(Boolean).join(" · ");
  const { alertAllDogFailure } = await import("@/lib/alldog/failure-alerts");
  await alertAllDogFailure({
    kind: "meta_leads",
    error,
    detail: `ליד ממטה לא עובד אחרי ${META_PROCESS_MAX_ATTEMPTS} ניסיונות (Meta ${row.externalId})${details ? ` · ${details}` : ""}`,
    phone: parsed?.phone ?? null,
  });
  if (row.isTest || row.testPhone) return;
  // A task without a lead (none could be created) — Racheli sees the details and calls.
  const { createTask } = await import("@/services/clients");
  const task = await createTask(row.businessId, prisma, {
    title: "ליד ממטה לא נקלט בפטרה — לחזור טלפונית",
    description: details || `Meta lead ${row.externalId}`,
    category: "LEADS",
    priority: "URGENT",
    dueAt: new Date().toISOString(),
  });
  const rep = voiceAgentSettings().salesRepUserId;
  if (rep) await prisma.task.update({ where: { id: task.id }, data: { assigneeUserId: rep } }).catch(() => {});
}

export interface ProcessResult {
  skipped?: "disabled" | "not_configured";
  claimed: number;
  created: number;
  merged: number;
  failed: number;
}

/** One pass. Never throws. */
export async function processMetaIntakes(opts: { now?: Date; limit?: number } = {}): Promise<ProcessResult> {
  const out: ProcessResult = { claimed: 0, created: 0, merged: 0, failed: 0 };
  if (!isMetaLeadsEnabled()) return { ...out, skipped: "disabled" };
  const businessId = allDogBusinessId();
  if (!businessId) return { ...out, skipped: "not_configured" };
  const now = opts.now ?? new Date();
  let candidates: IntakeRow[];
  try {
    candidates = await prisma.leadIntake.findMany({
      where: {
        provider: META_LEAD_PROVIDER,
        businessId,
        status: { in: [LEAD_INTAKE_STATUS.received, LEAD_INTAKE_STATUS.failed, META_PROCESSING_STATUS] },
        attempts: { lt: META_PROCESS_MAX_ATTEMPTS },
        // Rows from the (off) webhook have no answers until the poll fills them.
        sourceCreatedAt: { not: null },
      },
      orderBy: { createdAt: "asc" },
      take: 50,
      select: {
        id: true, businessId: true, externalId: true, status: true, attempts: true, updatedAt: true,
        sourceCreatedAt: true, answersJson: true, consentGiven: true, isTest: true, testPhone: true, campaignId: true, leadId: true,
      },
    });
  } catch (err) {
    console.error(`${LOG} list failed:`, err instanceof Error ? err.message : err);
    return out;
  }
  for (const row of candidates.filter((r) => isClaimable(r, now)).slice(0, opts.limit ?? 20)) {
    if (!(await claim(row))) continue;
    out.claimed++;
    try {
      const result = await processOne(row, now);
      await prisma.leadIntake.update({ where: { id: row.id }, data: { status: result === "created" ? LEAD_INTAKE_STATUS.created : LEAD_INTAKE_STATUS.merged, lastError: null } });
      out[result]++;
    } catch (err) {
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      console.error(`${LOG} intake ${row.externalId} failed (attempt ${row.attempts + 1}):`, message);
      out.failed++;
      await prisma.leadIntake.update({ where: { id: row.id }, data: { status: LEAD_INTAKE_STATUS.failed, lastError: message } }).catch(() => {});
      if (row.attempts + 1 >= META_PROCESS_MAX_ATTEMPTS) await giveUp(row, message).catch((e) => console.error(`${LOG} give-up failed:`, e));
    }
  }
  return out;
}
