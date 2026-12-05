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
import { validateIsraeliPhone } from "@/lib/validation";
import { META_LEAD_PROVIDER, LEAD_INTAKE_STATUS, isMetaLeadsEnabled } from "@/lib/alldog/meta-leads/rules";
import type { ParsedMetaAnswers } from "@/lib/alldog/meta-leads/fields";
import {
  META_LEAD_SOURCE,
  META_PROCESS_MAX_ATTEMPTS,
  META_PROCESSING_STATUS,
  META_STALE_PROCESSING_MS,
  META_TEST_LEAD_SOURCE,
  decideMetaLead,
  isClaimable,
  isMetaLeadsWaEnabled,
  metaAttribution,
  metaJournalText,
  metaIntakeRef,
  metaFirstName,
  metaLeadName,
  metaSkipJournal,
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
  createdAt: Date;
}

const INTAKE_SELECT = {
  id: true, businessId: true, externalId: true, status: true, attempts: true, updatedAt: true,
  sourceCreatedAt: true, answersJson: true, consentGiven: true, isTest: true, testPhone: true, campaignId: true, leadId: true, createdAt: true,
} as const;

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

/** Or (5.12): an existing lead filled the Meta form again. */
export const RETURNING_META_TASK_TITLE = "ליד קיים השאיר פרטים שוב בטופס מטה";

async function processOne(row: IntakeRow, now: Date): Promise<"created" | "merged"> {
  const { parsed, isOrganic } = answersOf(row);
  if (!parsed) throw new Error("no_answers");
  const rawPhone = parsed.phone?.trim() || null;
  const mobile = israeliMobile(rawPhone);
  // Or (5.12): a phone createLead would reject (foreign / broken) → the lead is created WITHOUT a
  // phone, so it is never matched or merged by phone; the number as typed goes to the journal + task.
  const validPhone = mobile ?? (rawPhone && !validateIsraeliPhone(rawPhone) ? rawPhone : null);
  const badPhone = !!rawPhone && !validPhone;
  const lookupPhone = validPhone;
  const businessId = row.businessId;

  // A retry after an earlier attempt already made / found the lead: reuse it, never a second one.
  const linked = row.leadId
    ? await prisma.lead.findFirst({ where: { id: row.leadId, businessId }, select: { id: true, createdAt: true } })
    : null;
  const linkedCreatedHere = !!linked && linked.createdAt.getTime() >= row.createdAt.getTime() - 1000;
  const active = !linked && lookupPhone ? (await resolveLeadForContact(businessId, lookupPhone, now)).active : null;
  // The customer check runs always — an existing customer never gets the bot, merged or not.
  const existingCustomerId = lookupPhone
    ? ((await (await import("@/services/clients")).findCustomersByPhone(businessId, prisma, lookupPhone).catch(() => [])) as Array<{ id: string }>)[0]?.id ?? null
    : null;

  // "A rep took the conversation" → no re-fill task on a merged lead.
  const waConv = mobile
    ? await prisma.waBotConversation.findUnique({ where: { businessId_phone: { businessId, phone: toWaId(mobile) } }, select: { status: true } }).catch(() => null)
    : null;
  const decision = decideMetaLead({
    isTest: row.isTest,
    testPhone: row.testPhone,
    mobile,
    badPhone,
    consentGiven: row.consentGiven,
    sourceCreatedAt: row.sourceCreatedAt,
    processedAt: now,
    existingCustomerId,
    hasActiveLead: linked ? !linkedCreatedHere : !!active,
    waEnabled: isMetaLeadsWaEnabled(),
    repHandling: waConv?.status === "handoff",
  });
  const source = decision.test ? META_TEST_LEAD_SOURCE : META_LEAD_SOURCE;
  const name = metaLeadName(parsed.fullName, decision.test);
  const attribution = metaAttribution(isOrganic, row.campaignId);
  const facts = { area: parsed.area, problem: parsed.problem, startTimeframe: parsed.startTimeframe };

  let leadId: string;
  let created: boolean;
  if (linked) {
    leadId = linked.id;
    created = linkedCreatedHere;
  } else if (lookupPhone) {
    ({ leadId, created } = await upsertLeadFromContact({
      businessId,
      phone: lookupPhone,
      name,
      placeholderName: metaLeadName(null, decision.test),
      source,
      attribution,
    }));
  } else {
    // No usable phone (foreign / broken, or none): a lead anyway, never matched by phone.
    const { createLead } = await import("@/services/clients");
    const { getFirstLeadStageId } = await import("@/lib/lead-stages");
    const { lead } = await createLead(businessId, prisma, { name, phone: null, source, stage: await getFirstLeadStageId(businessId), attribution });
    leadId = lead.id;
    created = true;
  }
  // Link the intake row right away: a later failure retries with this lead, never a second one.
  if (!linked) await prisma.leadIntake.update({ where: { id: row.id }, data: { leadId } });

  // The form's answers: set on a new lead, fill only empty fields on a merged one.
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { area: true, problem: true, startTimeframe: true } });
  const patch: Prisma.LeadUpdateInput = {};
  if (facts.area && (created || !lead?.area)) patch.area = facts.area;
  if (facts.problem && (created || !lead?.problem)) patch.problem = facts.problem;
  if (facts.startTimeframe && (created || !lead?.startTimeframe)) patch.startTimeframe = facts.startTimeframe;
  if (Object.keys(patch).length) await prisma.lead.update({ where: { id: leadId }, data: patch });

  // Journal + task: once per intake row, also across retries.
  const ref = metaIntakeRef(row.externalId);
  const journaled = await prisma.callLog.findFirst({ where: { leadId, summary: { contains: ref } }, select: { id: true } });
  if (!journaled) {
    await addLeadCallLog(leadId, metaJournalText(facts, { at: row.sourceCreatedAt ?? now, late: decision.late, noWaReason: decision.noWaReason, test: decision.test, ref, rawPhone }));
    // Or (5.12): alerts once per intake (inside the journal-once block), never for a test lead.
    // New lead → "ליד חדש נכנס" (WhatsApp + email + bell), like every other source.
    // Existing lead filled the form again (a warm lead back) → HIGH task for Racheli + "(חוזר)" alert with the stage.
    if (!decision.test) {
      const { alertNewLeadIfEnabled } = await import("@/lib/lead-alert");
      if (created) {
        await alertNewLeadIfEnabled(businessId, { name, phone: validPhone, requestedService: facts.problem ?? null, city: facts.area ?? null, source });
      } else {
        const current = await prisma.lead.findFirst({ where: { id: leadId, businessId }, select: { name: true, stage: true } });
        const stageName = current?.stage
          ? ((await prisma.leadStage.findFirst({ where: { id: current.stage, businessId }, select: { name: true } }))?.name ?? null)
          : null;
        const leadName = current?.name || name;
        if (!decision.task) {
          await createRacheliTask(businessId, leadId, {
            title: RETURNING_META_TASK_TITLE,
            description: [[leadName, rawPhone, facts.area, facts.problem, stageName ? `שלב: ${stageName}` : null].filter(Boolean).join(" · "), ref].join("\n"),
            priority: "HIGH",
          });
        }
        await alertNewLeadIfEnabled(
          businessId,
          { name: leadName, phone: validPhone, requestedService: facts.problem ?? null, city: facts.area ?? null, source },
          { kind: "returning", stageName },
        );
      }
    }
  }
  if (decision.task) {
    const tasked = await prisma.task.findFirst({ where: { businessId, relatedEntityType: "LEAD", relatedEntityId: leadId, description: { contains: ref } }, select: { id: true } });
    if (!tasked) {
      await createRacheliTask(businessId, leadId, {
        title: decision.task.title,
        description: [[parsed.fullName, rawPhone, facts.area, facts.problem, facts.startTimeframe].filter(Boolean).join(" · "), ref].filter(Boolean).join("\n"),
        priority: decision.task.priority,
      });
    }
  }

  // Unique per intake row ("meta-lead:<intakeId>") → a retry never queues a second message.
  if (!decision.noWaReason && mobile) {
    const { scheduleMetaFirstMessage } = await import("@/lib/alldog/meta-leads/first-message");
    const sch = await scheduleMetaFirstMessage({
      businessId,
      leadId,
      intakeId: row.id,
      waId: toWaId(mobile),
      mobile,
      firstName: metaFirstName(parsed.fullName),
      problem: parsed.problem,
      test: decision.test,
      processedAt: now,
    });
    if (sch.status === "failed") throw new Error("schedule_failed");
    if (sch.status === "skipped" && sch.reason && sch.reason !== "already_scheduled") {
      console.log(`${LOG} intake ${row.externalId}: first message skipped — ${sch.reason}`);
      await addLeadCallLog(leadId, metaSkipJournal(sch.reason));
    }
  }
  return created ? "created" : "merged";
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

/** A run that crashed / timed out on the LAST attempt leaves "processing" at the cap → give up loudly. */
async function giveUpStuck(businessId: string, now: Date) {
  try {
    const stuck = await prisma.leadIntake.findMany({
      where: {
        provider: META_LEAD_PROVIDER,
        businessId,
        status: META_PROCESSING_STATUS,
        attempts: { gte: META_PROCESS_MAX_ATTEMPTS },
        updatedAt: { lt: new Date(now.getTime() - META_STALE_PROCESSING_MS) },
      },
      take: 10,
      select: INTAKE_SELECT,
    });
    for (const row of stuck) {
      const r = await prisma.leadIntake.updateMany({
        where: { id: row.id, status: META_PROCESSING_STATUS, attempts: row.attempts },
        data: { status: LEAD_INTAKE_STATUS.failed, lastError: "stuck in processing (run crashed or timed out)" },
      });
      if (r.count === 1) await giveUp(row, "stuck in processing").catch((e) => console.error(`${LOG} give-up failed:`, e));
    }
  } catch (err) {
    console.error(`${LOG} stuck check failed:`, err instanceof Error ? err.message : err);
  }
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
        // Rows from the (off) webhook have no answers until the poll fills them. A row WITH answers
        // but without Meta's created_time is processed (and treated as late).
        NOT: { answersJson: { equals: Prisma.DbNull } },
      },
      orderBy: { createdAt: "asc" },
      take: 50,
      select: INTAKE_SELECT,
    });
  } catch (err) {
    console.error(`${LOG} list failed:`, err instanceof Error ? err.message : err);
    return out;
  }
  await giveUpStuck(businessId, now);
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
