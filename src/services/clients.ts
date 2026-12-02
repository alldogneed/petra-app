/**
 * Clients service — customers, leads, tasks.
 *
 * All functions: businessId first, db second, then args.
 * No Request/Response. Throws ServiceError on domain failures.
 *
 * Side effects (WhatsApp, GCal, engagement notifications) stay in the API route
 * because they are fire-and-forget and depend on session/request context.
 */

import type { LeadAttribution } from "@/lib/lead-attribution";
import { renameInPendingMessages } from "@/services/scheduled-message-rename";
import { normalizeDealValue, describeDealValueChange } from "@/lib/lead-deal-value";
import { localTimeToUtc } from "@/lib/slots";
import type { PrismaClient } from "@prisma/client";
import {
  validateIsraeliPhone, validateEmail, sanitizeName, normalizeIsraeliPhone,
} from "@/lib/validation";
import {
  getMaxCustomers, getMaxLeads, getMaxTasks, normalizeTier,
} from "@/lib/feature-flags";
import { getFirstLeadStageId } from "@/lib/lead-stages";
import { scheduleLeadFollowup } from "@/lib/reminder-service";
import { LOST_REASON_CODES } from "@/lib/constants";
import {
  buildSalesJournal, leadStatusOf, SALES_HISTORY_MAX_LEADS, SALES_HISTORY_MAX_LOGS, SALES_HISTORY_MAX_TASKS,
  type CustomerSalesHistory, type SalesHistoryLead,
} from "@/lib/lead-sales-history";
import { ServiceError } from "./types";
import { parseTagList, applyTagChange } from "@/lib/customer-filters";
import {
  getCustomerSummary, CUSTOMER_APPOINTMENT_SELECT, CUSTOMER_PAYMENT_SELECT, CUSTOMER_TIMELINE_SELECT,
  type CustomerSummary,
} from "./customer-detail";

export type DbClient = PrismaClient;
export { ServiceError };

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function phoneToNorm(raw: string): string | null {
  try {
    const normalized = normalizeIsraeliPhone(raw);
    const digits = normalized.replace(/\D/g, "");
    if (digits.startsWith("972") && digits.length >= 11) return digits;
    if (digits.startsWith("0") && digits.length >= 9) return "972" + digits.slice(1);
    return digits || null;
  } catch {
    return null;
  }
}

/**
 * Duplicate-phone filter: match on phoneNorm, plus legacy rows whose phoneNorm was never
 * filled (older imports) by their stored phone spellings. Always derived server-side.
 */
function duplicatePhoneWhere(rawPhone: string, phoneNorm: string) {
  const formatted = normalizeIsraeliPhone(rawPhone);
  const digits = formatted.replace(/\D/g, "");
  const spellings = Array.from(new Set([formatted, digits, rawPhone.trim()].filter(Boolean)));
  return {
    OR: [
      { phoneNorm },
      { phoneNorm: null, phone: { in: spellings } },
    ],
  };
}

/**
 * Customers of this business with this phone (any spelling), most recently updated first.
 * Same matching rule as the duplicate check on create/update. Empty for an unparseable phone.
 */
export async function findCustomersByPhone(
  businessId: string,
  db: DbClient,
  rawPhone: string
): Promise<Array<{ id: string; name: string }>> {
  const norm = phoneToNorm(rawPhone);
  if (!norm || norm.length < 9) return [];
  return db.customer.findMany({
    where: { businessId, ...duplicatePhoneWhere(rawPhone, norm) },
    orderBy: { updatedAt: "desc" },
    select: { id: true, name: true },
    take: 5,
  });
}

// Customers list (listCustomers, EnrichedCustomer) lives in ./customer-list.ts — re-exported here.
export { listCustomers, type CustomerListOptions, type CustomerListResult, type EnrichedCustomer } from "./customer-list";

// ─────────────────────────────────────────────────────────────────────────────
// Customers — get
// ─────────────────────────────────────────────────────────────────────────────

export async function getCustomer(businessId: string, db: DbClient, customerId: string) {
  const customer = await db.customer.findFirst({
    where: { id: customerId, businessId },
    include: {
      pets: {
        include: { health: true, behavior: true, medications: { orderBy: { createdAt: "desc" }, take: 50 } },
      },
      appointments: {
        select: CUSTOMER_APPOINTMENT_SELECT,
        orderBy: { date: "desc" }, take: 100,
      },
      payments: {
        select: CUSTOMER_PAYMENT_SELECT,
        orderBy: { createdAt: "desc" }, take: 20,
      },
      orders: {
        select: {
          id: true, orderType: true, status: true, subtotal: true,
          discountAmount: true, taxTotal: true, total: true,
          notes: true, createdAt: true, startAt: true, endAt: true,
          lines: { select: { id: true, name: true, quantity: true, unitPrice: true, lineSubtotal: true, lineTotal: true } },
          payments: { select: { id: true, amount: true, status: true } },
        },
        orderBy: { createdAt: "desc" }, take: 20,
      },
      trainingPrograms: {
        select: {
          id: true, dogId: true, name: true, programType: true,
          status: true, startDate: true, totalSessions: true,
          frequency: true, notes: true, createdAt: true,
          dog: { select: { name: true } },
          goals: {
            select: { id: true, title: true, status: true, progressPercent: true, sortOrder: true },
            orderBy: { sortOrder: "asc" }, take: 30,
          },
          // A count, not one row per completed session.
          _count: { select: { sessions: { where: { status: "COMPLETED" } } } },
        },
        orderBy: { createdAt: "desc" }, take: 20,
      },
      timelineEvents: {
        select: CUSTOMER_TIMELINE_SELECT,
        orderBy: { createdAt: "desc" }, take: 50,
      },
    },
  });
  if (!customer) return null;

  const summary: CustomerSummary = await getCustomerSummary(businessId, db, customerId);
  const { trainingPrograms, ...rest } = customer;
  return {
    ...rest,
    trainingPrograms: trainingPrograms.map(({ _count, ...p }) => ({ ...p, completedSessions: _count.sessions })),
    summary,
  };
}

export type CustomerDetail = NonNullable<Awaited<ReturnType<typeof getCustomer>>>;

// ─────────────────────────────────────────────────────────────────────────────
// Customers — sales history (leads linked to the customer)
// Shape: src/lib/lead-sales-history.ts (CustomerSalesHistory)
// ─────────────────────────────────────────────────────────────────────────────

export async function getCustomerSalesHistory(
  businessId: string,
  db: DbClient,
  customerId: string,
): Promise<CustomerSalesHistory | null> {
  const customer = await db.customer.findFirst({
    where: { id: customerId, businessId },
    select: { id: true },
  });
  if (!customer) return null;

  const leads = await db.lead.findMany({
    where: { businessId, customerId },
    orderBy: { createdAt: "desc" },
    take: SALES_HISTORY_MAX_LEADS,
    select: {
      id: true, name: true, phone: true, source: true, requestedService: true, notes: true,
      stage: true, createdAt: true, wonAt: true, wonByUserId: true, lostAt: true,
      lostReasonCode: true, lostReasonText: true, lastContactedAt: true, nextFollowUpAt: true,
      dealValue: true, trafficSource: true, landingPage: true, campaign: true, medium: true,
    },
  });
  if (leads.length === 0) return { customerId, leads: [] };

  const leadIds = leads.map((l) => l.id);
  const stageIds = Array.from(new Set(leads.map((l) => l.stage).filter(Boolean)));
  const wonByUserIds = Array.from(
    new Set(leads.map((l) => l.wonByUserId).filter((x): x is string => !!x)),
  );

  // leadIds are already tenant-scoped (lead.findMany above filters by businessId).
  const [logCounts, allLogs, stages, tasks, users] = await Promise.all([
    db.callLog.groupBy({
      by: ["leadId", "type"],
      where: { leadId: { in: leadIds } },
      _count: { _all: true },
    }),
    // One query for all leads (PgBouncer pool is small); per-lead cap applied below.
    db.callLog.findMany({
      where: { leadId: { in: leadIds } },
      orderBy: { createdAt: "desc" },
      take: SALES_HISTORY_MAX_LOGS * leadIds.length,
      select: { id: true, leadId: true, type: true, summary: true, treatment: true, createdAt: true },
    }),
    stageIds.length > 0
      ? db.leadStage.findMany({
          where: { businessId, id: { in: stageIds } },
          select: { id: true, name: true, color: true, isWon: true, isLost: true },
        })
      : Promise.resolve([]),
    db.task.findMany({
      where: { businessId, relatedEntityType: "LEAD", relatedEntityId: { in: leadIds } },
      orderBy: { createdAt: "desc" },
      // Upper bound across all leads; per-lead cap applied below.
      take: SALES_HISTORY_MAX_TASKS * leadIds.length,
      select: {
        id: true, title: true, status: true, dueAt: true, dueDate: true,
        completedAt: true, createdAt: true, relatedEntityId: true,
      },
    }),
    // wonByUserId = session.user.id = PlatformUser id. Resolve names only through this
    // business's memberships (active or former) — never other tenants' users, never emails.
    wonByUserIds.length > 0
      ? db.businessUser.findMany({
          where: { businessId, userId: { in: wonByUserIds } },
          select: { userId: true, user: { select: { name: true } } },
        })
      : Promise.resolve([] as Array<{ userId: string; user: { name: string } }>),
  ]);

  const stageById = new Map(stages.map((s) => [s.id, s]));
  const userNameById = new Map<string, string>(users.map((m) => [m.userId, m.user.name]));
  const lostLabelById = new Map<string, string>(LOST_REASON_CODES.map((r) => [r.id, r.label]));

  const totalLogs = new Map<string, number>();
  const callCounts = new Map<string, number>();
  for (const row of logCounts) {
    const n = row._count._all;
    totalLogs.set(row.leadId, (totalLogs.get(row.leadId) ?? 0) + n);
    if (row.type !== "stage_change" && row.type !== "deal_value") {
      callCounts.set(row.leadId, (callCounts.get(row.leadId) ?? 0) + n);
    }
  }

  const logsByLead = new Map<string, typeof allLogs>();
  for (const l of allLogs) {
    const list = logsByLead.get(l.leadId) ?? [];
    if (list.length < SALES_HISTORY_MAX_LOGS) list.push(l);
    logsByLead.set(l.leadId, list);
  }

  const tasksByLead = new Map<string, typeof tasks>();
  for (const t of tasks) {
    if (!t.relatedEntityId) continue;
    const list = tasksByLead.get(t.relatedEntityId) ?? [];
    if (list.length < SALES_HISTORY_MAX_TASKS) list.push(t);
    tasksByLead.set(t.relatedEntityId, list);
  }

  const toIso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

  const result: SalesHistoryLead[] = leads.map((lead) => {
    const s = stageById.get(lead.stage);
    const stage = s
      ? { id: s.id, name: s.name, color: s.color ?? null, isWon: s.isWon, isLost: s.isLost }
      : null;
    const lostReasonLabel = lead.lostReasonCode
      ? lostLabelById.get(lead.lostReasonCode) ?? lead.lostReasonCode
      : null;
    const logs = logsByLead.get(lead.id) ?? [];
    return {
      id: lead.id,
      name: lead.name,
      phone: lead.phone,
      source: lead.source,
      requestedService: lead.requestedService,
      notes: lead.notes,
      stage,
      status: leadStatusOf(lead, stage),
      createdAt: lead.createdAt.toISOString(),
      wonAt: toIso(lead.wonAt),
      wonByName: lead.wonByUserId ? userNameById.get(lead.wonByUserId) ?? null : null,
      lostAt: toIso(lead.lostAt),
      lostReasonCode: lead.lostReasonCode,
      lostReasonText: lead.lostReasonText,
      lastContactedAt: toIso(lead.lastContactedAt),
      nextFollowUpAt: toIso(lead.nextFollowUpAt),
      dealValue: lead.dealValue,
      trafficSource: lead.trafficSource,
      landingPage: lead.landingPage,
      campaign: lead.campaign,
      medium: lead.medium,
      callCount: callCounts.get(lead.id) ?? 0,
      journal: buildSalesJournal({
        leadId: lead.id,
        createdAt: lead.createdAt,
        wonAt: lead.wonAt,
        lostAt: lead.lostAt,
        lostReasonLabel,
        callLogs: logs,
        tasks: tasksByLead.get(lead.id) ?? [],
      }),
      journalTruncated: (totalLogs.get(lead.id) ?? 0) > logs.length,
    };
  });

  return { customerId, leads: result };
}

// ─────────────────────────────────────────────────────────────────────────────
// Customers — create
// ─────────────────────────────────────────────────────────────────────────────

export interface CreateCustomerInput {
  name: string;
  phone: string;
  email?: string | null;
  address?: string | null;
  idNumber?: string | null;
  secondContactName?: string | null;
  secondContactPhone?: string | null;
  notes?: string | null;
  tags?: string;
  source?: string;
}

export async function createCustomer(
  businessId: string,
  db: DbClient,
  input: CreateCustomerInput
) {
  // Tier limit
  const business = await db.business.findUnique({ where: { id: businessId }, select: { tier: true } });
  const maxCustomers = getMaxCustomers(business?.tier);
  if (maxCustomers !== null) {
    const count = await db.customer.count({ where: { businessId } });
    if (count >= maxCustomers) {
      throw new ServiceError(
        `הגעת לתקרת ${maxCustomers} הלקוחות במסלול החינמי. שדרג לבייסיק כדי להוסיף ללא הגבלה.`,
        "VALIDATION",
        { code: "LIMIT_REACHED" }
      );
    }
  }

  const safeName = sanitizeName(input.name);
  if (!safeName) throw new ServiceError("שם לא תקין", "VALIDATION");

  const phoneErr = validateIsraeliPhone(input.phone);
  if (phoneErr) throw new ServiceError(phoneErr, "VALIDATION");

  if (input.email) {
    const emailErr = validateEmail(input.email);
    if (emailErr) throw new ServiceError(emailErr, "VALIDATION");
  }
  if (input.notes && input.notes.length > 5000) throw new ServiceError("הערות ארוכות מדי (מקסימום 5000 תווים)", "VALIDATION");
  if (input.address && input.address.length > 500) throw new ServiceError("כתובת ארוכה מדי (מקסימום 500 תווים)", "VALIDATION");

  const normalizedPhone = normalizeIsraeliPhone(input.phone);
  const phoneNorm = phoneToNorm(input.phone);

  // Duplicate phone check
  if (phoneNorm) {
    const existing = await db.customer.findFirst({
      where: { businessId, ...duplicatePhoneWhere(input.phone, phoneNorm) },
      select: { id: true, name: true },
    });
    if (existing) {
      throw new ServiceError(
        `לקוח עם מספר טלפון זה כבר קיים במערכת (${existing.name})`,
        "CONFLICT",
        { code: "DUPLICATE_PHONE", existingId: existing.id, existingName: existing.name }
      );
    }
  }

  let tags = "[]";
  if (input.tags) {
    try {
      const parsed = JSON.parse(input.tags);
      tags = Array.isArray(parsed) ? JSON.stringify(parsed) : "[]";
    } catch {
      tags = JSON.stringify(input.tags.split(",").map((t) => t.trim()).filter(Boolean));
    }
  }

  const customer = await db.customer.create({
    data: {
      name: safeName, phone: normalizedPhone, phoneNorm,
      email: input.email || null, address: input.address || null,
      idNumber: input.idNumber || null,
      secondContactName: input.secondContactName || null,
      secondContactPhone: input.secondContactPhone || null,
      notes: input.notes || null, tags,
      source: input.source || "manual",
      businessId,
    },
  });

  await db.timelineEvent.create({
    data: { type: "customer_created", description: `לקוח חדש נוצר: ${customer.name}`, customerId: customer.id, businessId },
  });

  return customer;
}

// ─────────────────────────────────────────────────────────────────────────────
// Customers — update
// ─────────────────────────────────────────────────────────────────────────────

export interface UpdateCustomerInput {
  name?: string;
  phone?: string;
  /** @deprecated ignored — derived server-side from `phone`. */
  phoneNorm?: string | null;
  email?: string | null;
  address?: string | null;
  idNumber?: string | null;
  secondContactName?: string | null;
  secondContactPhone?: string | null;
  notes?: string | null;
  tags?: string | null;
  source?: string | null;
}

/** Split a comma-separated tag string (MCP input) into trimmed, de-duplicated tags (≤ 30 chars each). Pure. */
export function splitTagInput(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const out: string[] = [];
  for (const t of raw.split(",")) {
    const tag = t.trim().slice(0, 30);
    if (tag && !out.includes(tag)) out.push(tag);
  }
  return out;
}

/**
 * New tag list for a client update (MCP update_client). Pure.
 * `tags` replaces the whole list (empty string = clear); `add_tags` / `remove_tags`
 * apply on top. Returns null when no tag field was given (tags unchanged).
 */
export function mergeClientTags(
  storedTags: string | null | undefined,
  change: { tags?: string; add_tags?: string; remove_tags?: string }
): string[] | null {
  if (change.tags === undefined && change.add_tags === undefined && change.remove_tags === undefined) return null;
  let list = change.tags !== undefined ? splitTagInput(change.tags) : parseTagList(storedTags);
  for (const t of splitTagInput(change.add_tags)) list = applyTagChange(list, "add_tag", t);
  for (const t of splitTagInput(change.remove_tags)) list = applyTagChange(list, "remove_tag", t);
  return list.slice(0, 50);
}

export async function updateCustomer(
  businessId: string,
  db: DbClient,
  customerId: string,
  input: UpdateCustomerInput
) {
  const existing = await db.customer.findFirst({ where: { id: customerId, businessId }, select: { id: true, name: true } });
  if (!existing) throw new ServiceError("לקוח לא נמצא", "NOT_FOUND");

  // Whitelisted columns only. phoneNorm is NEVER taken from the caller — it is derived
  // from `phone` below so duplicate detection can't be bypassed.
  const UPDATABLE = [
    "name", "phone", "email", "address", "idNumber", "secondContactName",
    "secondContactPhone", "notes", "tags", "source",
  ] as const;
  const data: Record<string, unknown> = {};
  for (const k of UPDATABLE) {
    if (input[k] !== undefined) data[k] = input[k];
  }

  if (input.name !== undefined) {
    const safeName = sanitizeName(input.name);
    if (!safeName) throw new ServiceError("שם לא תקין", "VALIDATION");
    data.name = safeName;
  }

  if (input.phone !== undefined) {
    const phoneErr = validateIsraeliPhone(input.phone);
    if (phoneErr) throw new ServiceError(phoneErr, "VALIDATION");
    const normalized = normalizeIsraeliPhone(input.phone);
    data.phone = normalized;
    const newPhoneNorm = phoneToNorm(input.phone);
    data.phoneNorm = newPhoneNorm;

    if (newPhoneNorm) {
      const duplicate = await db.customer.findFirst({
        where: { businessId, NOT: { id: customerId }, ...duplicatePhoneWhere(input.phone, newPhoneNorm) },
        select: { id: true, name: true },
      });
      if (duplicate) {
        throw new ServiceError(
          `לקוח עם מספר טלפון זה כבר קיים במערכת (${duplicate.name})`,
          "CONFLICT",
          { code: "DUPLICATE_PHONE", existingId: duplicate.id, existingName: duplicate.name }
        );
      }
    }
  }

  if (input.email) {
    const emailErr = validateEmail(input.email);
    if (emailErr) throw new ServiceError(emailErr, "VALIDATION");
  }

  // Length limits (match createCustomer)
  if (input.notes !== undefined && input.notes && (input.notes as string).length > 5000) {
    throw new ServiceError("הערות ארוכות מדי (מקסימום 5000 תווים)", "VALIDATION");
  }
  if (input.address !== undefined && input.address && (input.address as string).length > 500) {
    throw new ServiceError("כתובת ארוכה מדי (מקסימום 500 תווים)", "VALIDATION");
  }

  const updated = await db.customer.update({ where: { id: customerId, businessId }, data });
  // Renamed → messages already queued carry the new name (נדב 1/12/2026).
  if (typeof data.name === "string" && data.name.trim() && data.name.trim() !== existing.name.trim()) {
    await renameInPendingMessages(db, businessId, customerId, existing.name, data.name);
  }
  return updated;
}

// ─────────────────────────────────────────────────────────────────────────────
// Customers — delete (cascade per CLAUDE.md rule #17)
// ─────────────────────────────────────────────────────────────────────────────

export async function deleteCustomer(businessId: string, db: DbClient, customerId: string) {
  const customer = await db.customer.findFirst({ where: { id: customerId, businessId }, select: { id: true, name: true } });
  if (!customer) throw new ServiceError("Not found", "NOT_FOUND");

  const cid = customerId;
  await db.invoiceDocument.updateMany({ where: { customerId: cid }, data: { originalInvoiceId: null } });
  await db.invoiceDocument.deleteMany({ where: { customerId: cid } });
  await db.invoiceJob.deleteMany({ where: { customerId: cid } });
  await db.payment.deleteMany({ where: { customerId: cid } });
  await db.appointment.deleteMany({ where: { customerId: cid } });
  const orders = await db.order.findMany({ where: { customerId: cid }, select: { id: true } });
  if (orders.length > 0) await db.orderLine.deleteMany({ where: { orderId: { in: orders.map((o) => o.id) } } });
  await db.order.deleteMany({ where: { customerId: cid } });
  await db.boardingStay.updateMany({ where: { customerId: cid }, data: { customerId: null } });
  await db.lead.updateMany({ where: { customerId: cid }, data: { customerId: null } });
  await db.trainingProgram.updateMany({ where: { customerId: cid }, data: { customerId: null } });
  await db.booking.deleteMany({ where: { customerId: cid } });
  await db.scheduledMessage.deleteMany({ where: { customerId: cid } });
  await db.contractRequest.deleteMany({ where: { customerId: cid } });
  await db.intakeForm.deleteMany({ where: { customerId: cid } });
  await db.timelineEvent.deleteMany({ where: { customerId: cid } });
  await db.serviceDogRecipient.deleteMany({ where: { customerId: cid } });
  await db.trainingGroupParticipant.deleteMany({ where: { customerId: cid } });
  await db.task.deleteMany({ where: { relatedEntityType: "CUSTOMER", relatedEntityId: cid } });
  // A dog with boarding stays / training programs can't be deleted (FK) — that failed the
  // whole delete AFTER payments/appointments were already gone. Keep those dogs (history),
  // detached from the customer (Pet.customerId is nullable); delete the rest.
  const keptPets = await db.pet.findMany({
    where: { customerId: cid, OR: [{ boardingStays: { some: {} } }, { trainingPrograms: { some: {} } }, { careLogs: { some: {} } }, { bookingDogs: { some: {} } }] },
    select: { id: true },
  });
  if (keptPets.length) {
    await db.pet.updateMany({ where: { id: { in: keptPets.map((p) => p.id) } }, data: { customerId: null } });
  }
  await db.pet.deleteMany({ where: { customerId: cid } });
  await db.customer.delete({ where: { id: cid } });

  return customer;
}

// ─────────────────────────────────────────────────────────────────────────────
// Leads
// ─────────────────────────────────────────────────────────────────────────────

function leadPhoneToNorm(raw: string): string | null {
  try {
    const normalized = normalizeIsraeliPhone(raw);
    const digits = normalized.replace(/\D/g, "");
    if (digits.startsWith("972") && digits.length >= 11) return digits;
    if (digits.startsWith("0") && digits.length >= 9) return "972" + digits.slice(1);
    return null;
  } catch {
    return null;
  }
}

export async function listLeads(businessId: string, db: DbClient) {
  const leads = await db.lead.findMany({
    where: { businessId },
    include: { customer: true, callLogs: true },
    orderBy: { createdAt: "desc" },
    take: 1000,
  });

  // Duplicate detection
  const normByLeadId = new Map<string, string>();
  for (const lead of leads) {
    if (lead.phone) {
      const norm = leadPhoneToNorm(lead.phone);
      if (norm) normByLeadId.set(lead.id, norm);
    }
  }
  const allNorms = [...new Set(normByLeadId.values())];
  const matchingCustomers = allNorms.length > 0
    ? await db.customer.findMany({
        where: { businessId, phoneNorm: { in: allNorms } },
        select: { id: true, name: true, phoneNorm: true },
      })
    : [];
  const normToCustomer = new Map(
    matchingCustomers.filter((c) => c.phoneNorm).map((c) => [c.phoneNorm!, { id: c.id, name: c.name }])
  );
  const normToLeads = new Map<string, { id: string; name: string }[]>();
  for (const lead of leads) {
    const norm = normByLeadId.get(lead.id);
    if (norm) {
      if (!normToLeads.has(norm)) normToLeads.set(norm, []);
      normToLeads.get(norm)!.push({ id: lead.id, name: lead.name });
    }
  }

  return leads.map((lead) => {
    const norm = normByLeadId.get(lead.id) ?? null;
    const existingCustomer = norm ? (normToCustomer.get(norm) ?? null) : null;
    const duplicateLead = norm
      ? (normToLeads.get(norm)?.find((l) => l.id !== lead.id) ?? null)
      : null;
    return { ...lead, existingCustomer, duplicateLead };
  });
}

export interface CreateLeadInput {
  name: string;
  phone?: string | null;
  email?: string | null;
  city?: string | null;
  address?: string | null;
  requestedService?: string | null;
  source?: string;
  stage?: string;
  notes?: string | null;
  customerId?: string;
  /** Manual deal value ("ערך עסקה", ILS). null/undefined = not entered. */
  dealValue?: number | string | null;
  /** Optional traffic attribution — already normalized via normalizeAttributionInput(). */
  attribution?: LeadAttribution | null;
}

export async function createLead(businessId: string, db: DbClient, input: CreateLeadInput) {
  // Tier limit
  const business = await db.business.findUnique({
    where: { id: businessId },
    select: { tier: true, phone: true, name: true, featureOverrides: true },
  });
  const maxLeads = getMaxLeads(normalizeTier(business?.tier));
  if (maxLeads !== null) {
    const currentCount = await db.lead.count({ where: { businessId } });
    if (currentCount >= maxLeads) {
      throw new ServiceError(
        `הגעת לתקרת ${maxLeads} הלידים במסלול החינמי. שדרג לבייסיק כדי להוסיף ללא הגבלה.`,
        "VALIDATION",
        { code: "LIMIT_REACHED" }
      );
    }
  }

  const sanitizedName = sanitizeName(input.name);
  if (!sanitizedName || sanitizedName.length < 2) throw new ServiceError("שם לא תקין — נא להזין לפחות 2 תווים", "VALIDATION");

  if (input.email) {
    const emailErr = validateEmail(input.email);
    if (emailErr) throw new ServiceError(emailErr, "VALIDATION");
  }
  if (input.phone) {
    const phoneErr = validateIsraeliPhone(input.phone);
    if (phoneErr) throw new ServiceError(phoneErr, "VALIDATION");
  }
  if (input.notes && input.notes.length > 5000) throw new ServiceError("הערות ארוכות מדי (מקסימום 5000 תווים)", "VALIDATION");
  const createDealValue = normalizeDealValue(input.dealValue);
  if (!createDealValue.ok) throw new ServiceError(createDealValue.error, "VALIDATION");

  // Duplicate detection
  let existingCustomer: { id: string; name: string } | null = null;
  let duplicateLead: { id: string; name: string } | null = null;
  if (input.phone) {
    const norm = leadPhoneToNorm(input.phone);
    if (norm) {
      const dupCust = await db.customer.findFirst({
        where: { businessId, phoneNorm: norm },
        select: { id: true, name: true },
      });
      if (dupCust) existingCustomer = dupCust;

      const existingLeads = await db.lead.findMany({
        where: { businessId, phone: { not: null } },
        select: { id: true, name: true, phone: true },
      });
      for (const l of existingLeads) {
        if (l.phone && leadPhoneToNorm(l.phone) === norm) {
          duplicateLead = { id: l.id, name: l.name };
          break;
        }
      }
    }
  }

  // Stage resolution
  let resolvedStage = input.stage;
  if (input.stage) {
    const validStage = await db.leadStage.findFirst({ where: { id: input.stage, businessId } });
    if (!validStage) throw new ServiceError("Invalid stage value", "VALIDATION");
  } else {
    resolvedStage = await getFirstLeadStageId(businessId);
  }

  // IDOR: validate customerId belongs to this business
  if (input.customerId) {
    const customerCheck = await db.customer.findFirst({
      where: { id: input.customerId, businessId },
      select: { id: true },
    });
    if (!customerCheck) throw new ServiceError("לקוח לא נמצא", "NOT_FOUND");
  }

  const lead = await db.lead.create({
    data: {
      businessId, name: sanitizedName,
      phone: input.phone ?? undefined, email: input.email ?? undefined,
      city: input.city || null, address: input.address || null,
      requestedService: input.requestedService || null,
      source: input.source, stage: resolvedStage,
      notes: input.notes ?? undefined,
      customerId: input.customerId || undefined,
      dealValue: createDealValue.value,
      ...(input.attribution ?? {}),
    },
    include: { customer: true, callLogs: true },
  });

  if (createDealValue.value !== null) {
    const log = await db.callLog.create({
      data: { leadId: lead.id, type: "deal_value", summary: describeDealValueChange(null, createDealValue.value), treatment: "" },
    });
    lead.callLogs.push(log);
  }

  // lead_followup automation — hooked here ONCE so every createLead caller
  // (POST /api/leads, MCP create_lead) is covered without per-route duplication.
  // This only creates a ScheduledMessage DB row (the cron does the actual send),
  // so it does not violate the "WhatsApp sends stay in routes" convention above.
  // Awaited (Vercel kills detached promises); errors never fail the request.
  await scheduleLeadFollowup({
    id: lead.id,
    businessId,
    name: lead.name,
    phone: lead.phone,
    requestedService: lead.requestedService,
    customerId: lead.customerId,
  }).catch((err) => console.error("scheduleLeadFollowup (createLead) failed (non-critical):", err));

  return {
    lead,
    existingCustomer,
    duplicateLead,
    // caller needs these for WhatsApp notification
    business: business ? { tier: business.tier, phone: business.phone, featureOverrides: business.featureOverrides } : null,
  };
}

export interface UpdateLeadInput {
  stage?: string;
  name?: string;
  phone?: string | null;
  email?: string | null;
  city?: string | null;
  address?: string | null;
  requestedService?: string | null;
  source?: string;
  notes?: string | null;
  lostReasonCode?: string | null;
  lostReasonText?: string | null;
  lastContactedAt?: string | null;
  wonAt?: string | null;
  lostAt?: string | null;
  nextFollowUpAt?: string | null;
  followUpStatus?: string | null;
  previousStageId?: string | null;
  /** Manual deal value ("ערך עסקה", ILS). null clears it. */
  dealValue?: number | string | null;
}

/**
 * A closed lead (won/lost) no longer needs its pending follow-up: clear the date and
 * cancel the auto follow-up tasks created before closure. Called on every close path
 * (stage change to a won/lost stage, explicit wonAt/lostAt, close-won/close-lost routes).
 * A follow-up explicitly set AFTER closing (post-sale check-in) is not touched here.
 */
export async function clearLeadFollowUps(businessId: string, db: DbClient, leadId: string): Promise<{ tasksCanceled: number }> {
  const res = await db.task.updateMany({
    where: { businessId, relatedEntityType: "LEAD", relatedEntityId: leadId, category: "LEADS", status: { in: ["OPEN", "IN_PROGRESS"] } },
    data: { status: "CANCELED" },
  });
  await db.lead.updateMany({
    where: { id: leadId, businessId },
    data: { nextFollowUpAt: null, followUpStatus: "completed", followUpTaskId: null },
  });
  // Open meetings with a closed lead (won elsewhere / lost) must stop blocking the
  // calendar and online booking, and their reminders must not go out. The "התקיימה"
  // outcome claims its own meeting before converting, so only the OTHER ones close here.
  const openMeetings = await db.leadMeeting.findMany({
    where: { businessId, leadId, status: "scheduled" },
    select: { id: true },
  });
  if (openMeetings.length > 0) {
    const ids = openMeetings.map((m) => m.id);
    await db.leadMeeting.updateMany({
      where: { businessId, id: { in: ids }, status: "scheduled" },
      data: { status: "canceled", outcomeAt: new Date() },
    });
    await db.scheduledMessage.updateMany({
      where: { businessId, relatedEntityType: "LEAD_MEETING", relatedEntityId: { in: ids }, status: "PENDING" },
      data: { status: "CANCELED" },
    });
  }
  return { tasksCanceled: res.count };
}

export async function updateLead(
  businessId: string,
  db: DbClient,
  leadId: string,
  input: UpdateLeadInput,
  /** PlatformUser id of whoever made the change — recorded as the closer (wonByUserId / lostByUserId). */
  actorUserId?: string | null
) {
  const existing = await db.lead.findFirst({ where: { id: leadId, businessId } });
  if (!existing) throw new ServiceError("Lead not found", "NOT_FOUND");

  // Stage validation + won/lost auto-stamp
  let autoWonAt: Date | null | undefined;
  let autoLostAt: Date | null | undefined;
  // lostByUserId follows the stage (wonByUserId is handled below together with wonAt)
  let closerData: { lostByUserId?: string | null } = {};
  if (input.stage !== undefined) {
    const validStage = await db.leadStage.findFirst({ where: { id: input.stage, businessId } });
    if (!validStage) throw new ServiceError("Invalid stage", "VALIDATION");
    if (input.stage !== existing.stage) {
      if (validStage.isWon) { autoWonAt = new Date(); autoLostAt = null; }
      else if (validStage.isLost) { autoLostAt = new Date(); autoWonAt = null; }
      else { autoWonAt = null; autoLostAt = null; }
      closerData = { lostByUserId: validStage.isLost ? actorUserId ?? null : null };
    }
  }

  // ── Input validation (mirror createLead) ──
  if (input.name !== undefined) {
    const safeName = sanitizeName(input.name);
    if (!safeName || safeName.length < 2) throw new ServiceError("שם לא תקין — נא להזין לפחות 2 תווים", "VALIDATION");
    input.name = safeName;
  }
  if (input.email) {
    const emailErr = validateEmail(input.email);
    if (emailErr) throw new ServiceError(emailErr, "VALIDATION");
  }
  if (input.phone) {
    const phoneErr = validateIsraeliPhone(input.phone);
    if (phoneErr) throw new ServiceError(phoneErr, "VALIDATION");
  }
  if (input.notes !== undefined && input.notes && input.notes.length > 5000) throw new ServiceError("הערות ארוכות מדי (מקסימום 5000 תווים)", "VALIDATION");
  if (input.city !== undefined && input.city && input.city.length > 200) throw new ServiceError("שם עיר ארוך מדי (מקסימום 200 תווים)", "VALIDATION");
  if (input.address !== undefined && input.address && input.address.length > 500) throw new ServiceError("כתובת ארוכה מדי (מקסימום 500 תווים)", "VALIDATION");
  if (input.requestedService !== undefined && input.requestedService && input.requestedService.length > 500) throw new ServiceError("שם שירות ארוך מדי (מקסימום 500 תווים)", "VALIDATION");
  if (input.lostReasonText !== undefined && input.lostReasonText && input.lostReasonText.length > 1000) throw new ServiceError("סיבת אובדן ארוכה מדי (מקסימום 1000 תווים)", "VALIDATION");
  let nextDealValue: number | null | undefined;
  if (input.dealValue !== undefined) {
    const parsed = normalizeDealValue(input.dealValue);
    if (!parsed.ok) throw new ServiceError(parsed.error, "VALIDATION");
    nextDealValue = parsed.value;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data: any = {
    ...(input.stage !== undefined && { stage: input.stage }),
    ...(input.name !== undefined && { name: input.name }),
    ...(input.phone !== undefined && { phone: input.phone }),
    ...(input.email !== undefined && { email: input.email }),
    ...(input.city !== undefined && { city: input.city }),
    ...(input.address !== undefined && { address: input.address }),
    ...(input.requestedService !== undefined && { requestedService: input.requestedService }),
    ...(input.source !== undefined && { source: input.source }),
    ...(input.notes !== undefined && { notes: input.notes }),
    ...(input.lostReasonCode !== undefined && { lostReasonCode: input.lostReasonCode }),
    ...(input.lostReasonText !== undefined && { lostReasonText: input.lostReasonText }),
    ...(input.lastContactedAt !== undefined && { lastContactedAt: input.lastContactedAt ? new Date(input.lastContactedAt) : null }),
    ...(input.wonAt !== undefined
      ? { wonAt: input.wonAt ? new Date(input.wonAt) : null }
      : autoWonAt !== undefined ? { wonAt: autoWonAt } : {}),
    ...(input.lostAt !== undefined
      ? { lostAt: input.lostAt ? new Date(input.lostAt) : null }
      : autoLostAt !== undefined ? { lostAt: autoLostAt } : {}),
    // "נסגר ע״י" for the customer sales history: stamp on win, clear when the lead leaves won
    ...((input.wonAt !== undefined ? !!input.wonAt : autoWonAt instanceof Date)
      ? { wonByUserId: actorUserId ?? null }
      : (input.wonAt === null || autoWonAt === null) ? { wonByUserId: null } : {}),
    ...(input.nextFollowUpAt !== undefined && { nextFollowUpAt: input.nextFollowUpAt ? new Date(input.nextFollowUpAt) : null }),
    ...(input.followUpStatus !== undefined && { followUpStatus: input.followUpStatus }),
    ...(input.previousStageId !== undefined && { previousStageId: input.previousStageId }),
    ...(nextDealValue !== undefined && { dealValue: nextDealValue }),
    ...closerData,
  };

  const lead = await db.lead.update({ where: { id: leadId, businessId }, data, include: { customer: true, callLogs: true } });

  // Deal value change → journal entry in the lead's history
  if (nextDealValue !== undefined && nextDealValue !== existing.dealValue) {
    const log = await db.callLog.create({
      data: { leadId, type: "deal_value", summary: describeDealValueChange(existing.dealValue, nextDealValue), treatment: "" },
    });
    lead.callLogs.push(log);
  }

  // Closing the lead (won/lost) clears its pending follow-up — unless the caller is
  // explicitly setting a new follow-up in the same call (post-sale check-in).
  const closingNow = (autoWonAt instanceof Date) || (autoLostAt instanceof Date) || !!input.wonAt || !!input.lostAt;
  if (closingNow && input.nextFollowUpAt === undefined) {
    await clearLeadFollowUps(businessId, db, leadId);
    lead.nextFollowUpAt = null;
    lead.followUpStatus = "completed";
  }

  // Follow-up task sync
  if (input.nextFollowUpAt !== undefined) {
    if (existing.followUpTaskId) {
      await db.task.deleteMany({
        where: { id: existing.followUpTaskId, businessId, status: { not: "COMPLETED" } },
      });
    }
    if (input.nextFollowUpAt) {
      const newTask = await db.task.create({
        data: {
          businessId, title: `מעקב עם ${existing.name}`,
          description: `מעקב עם ${existing.name}${existing.phone ? ` — ${existing.phone}` : ""}`,
          category: "LEADS", priority: "MEDIUM", status: "OPEN",
          dueDate: new Date(input.nextFollowUpAt),
          relatedEntityType: "LEAD", relatedEntityId: existing.id,
        },
      });
      await db.lead.update({ where: { id: leadId, businessId }, data: { followUpTaskId: newTask.id } });
    } else {
      await db.lead.update({ where: { id: leadId, businessId }, data: { followUpTaskId: null } });
    }
  }

  return lead;
}

export async function deleteLead(businessId: string, db: DbClient, leadId: string) {
  const existing = await db.lead.findFirst({ where: { id: leadId, businessId } });
  if (!existing) throw new ServiceError("Lead not found", "NOT_FOUND");

  await db.task.deleteMany({ where: { businessId, relatedEntityType: "LEAD", relatedEntityId: leadId } });

  try {
    await db.lead.delete({ where: { id: leadId, businessId } });
  } catch (err) {
    if (err && typeof err === "object" && (err as { code?: string }).code === "P2025") {
      return { alreadyDeleted: true };
    }
    throw err;
  }

  return { alreadyDeleted: false };
}

// ─────────────────────────────────────────────────────────────────────────────
// Tasks
// ─────────────────────────────────────────────────────────────────────────────

export interface TaskListOptions {
  category?: string;
  status?: string;
  excludeCompleted?: boolean;
  from?: string;
  to?: string;
  relatedEntityType?: string;
  relatedEntityId?: string;
}

const VALID_CATEGORIES = ["BOARDING", "TRAINING", "LEADS", "GENERAL", "HEALTH", "MEDICATION", "FEEDING"];
const VALID_STATUSES = ["OPEN", "IN_PROGRESS", "COMPLETED", "CANCELED"];
const VALID_ENTITY_TYPES = ["CUSTOMER", "DOG", "LEAD"];

export async function listTasks(businessId: string, db: DbClient, opts: TaskListOptions = {}) {
  const { category, status, excludeCompleted, from, to, relatedEntityType, relatedEntityId } = opts;

  if (category && !VALID_CATEGORIES.includes(category)) throw new ServiceError("Invalid category filter", "VALIDATION");
  if (status && !VALID_STATUSES.includes(status)) throw new ServiceError("Invalid status filter", "VALIDATION");
  if (relatedEntityType && !VALID_ENTITY_TYPES.includes(relatedEntityType)) throw new ServiceError("Invalid relatedEntityType filter", "VALIDATION");

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const where: any = { businessId };
  if (category) where.category = category;
  if (status) where.status = status;
  else if (excludeCompleted) where.status = { not: "COMPLETED" };
  if (relatedEntityType) where.relatedEntityType = relatedEntityType;
  if (relatedEntityId) where.relatedEntityId = relatedEntityId;

  if (from || to) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const dateFilter: any = {};
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const atFilter: any = {};
    // Bounds are Israel-local days (server runs in UTC — a naive "T23:59:59" leaked the
    // first hours of the next Israel day into the range).
    const IL_TZ = "Asia/Jerusalem";
    if (from) {
      if (isNaN(new Date(from + "T00:00:00Z").getTime())) throw new ServiceError("Invalid from date", "VALIDATION");
      const d = localTimeToUtc("00:00", from, IL_TZ);
      dateFilter.gte = d; atFilter.gte = d;
    }
    if (to) {
      if (isNaN(new Date(to + "T00:00:00Z").getTime())) throw new ServiceError("Invalid to date", "VALIDATION");
      const d = new Date(localTimeToUtc("23:59", to, IL_TZ).getTime() + 59_999);
      dateFilter.lte = d; atFilter.lte = d;
    }
    where.OR = [{ dueDate: dateFilter }, { dueAt: atFilter }];
  }

  const tasks = await db.task.findMany({
    where,
    orderBy: [{ dueDate: "asc" }, { priority: "desc" }, { createdAt: "desc" }],
    // Was 200: with oldest-first ordering the cap was hit by stale closed-lead follow-ups,
    // and newer open tasks (incl. GENERAL ones) silently disappeared from the UI and MCP.
    take: 1000,
  });

  const customerIds = [...new Set(tasks.filter((t) => t.relatedEntityType === "CUSTOMER" && t.relatedEntityId).map((t) => t.relatedEntityId!))];
  const petIds = [...new Set(tasks.filter((t) => t.relatedEntityType === "DOG" && t.relatedEntityId).map((t) => t.relatedEntityId!))];
  const leadIds = [...new Set(tasks.filter((t) => t.relatedEntityType === "LEAD" && t.relatedEntityId).map((t) => t.relatedEntityId!))];

  const [relCustomers, relPets, relLeads] = await Promise.all([
    customerIds.length > 0 ? db.customer.findMany({ where: { id: { in: customerIds }, businessId }, select: { id: true, name: true } }) : [],
    petIds.length > 0 ? db.pet.findMany({ where: { id: { in: petIds }, customer: { businessId } }, select: { id: true, name: true, customerId: true } }) : [],
    leadIds.length > 0 ? db.lead.findMany({ where: { id: { in: leadIds }, businessId }, select: { id: true, name: true, lostAt: true, wonAt: true } }) : [],
  ]);

  const customerNameMap = new Map(relCustomers.map((c) => [c.id, c.name]));
  const petMap = new Map(relPets.map((p) => [p.id, { name: p.name, customerId: p.customerId }]));
  const leadNameMap = new Map(relLeads.map((l) => [l.id, l.name]));
  // A follow-up task is hidden only if it predates the lead's closure (stale). A follow-up
  // the user sets AFTER winning/losing the lead (post-sale check-in) must stay visible.
  const closedLeadAt = new Map(
    relLeads.filter((l) => l.lostAt || l.wonAt).map((l) => [l.id, (l.lostAt ?? l.wonAt) as Date])
  );

  const filtered = relatedEntityId
    ? tasks
    : tasks.filter((t) => {
        if (t.relatedEntityType !== "LEAD" || !t.relatedEntityId) return true;
        const closedAt = closedLeadAt.get(t.relatedEntityId);
        return !closedAt || t.createdAt > closedAt;
      });

  return filtered.map((t) => ({
    ...t,
    relatedEntityName:
      t.relatedEntityType === "CUSTOMER" ? (customerNameMap.get(t.relatedEntityId!) ?? null) :
      t.relatedEntityType === "DOG"      ? (petMap.get(t.relatedEntityId!)?.name ?? null) :
      t.relatedEntityType === "LEAD"     ? (leadNameMap.get(t.relatedEntityId!) ?? null) : null,
    relatedEntityCustomerId:
      t.relatedEntityType === "CUSTOMER" ? t.relatedEntityId :
      t.relatedEntityType === "DOG"      ? (petMap.get(t.relatedEntityId!)?.customerId ?? null) : null,
    relatedEntityLeadId: t.relatedEntityType === "LEAD" ? t.relatedEntityId ?? null : null,
  }));
}

export interface CreateTaskInput {
  title: string;
  description?: string;
  category?: string;
  priority?: string;
  status?: string;
  dueAt?: string;
  dueDate?: string;
  relatedEntityType?: string;
  relatedEntityId?: string;
}

export async function createTask(businessId: string, db: DbClient, input: CreateTaskInput) {
  // Tier limit
  const business = await db.business.findUnique({ where: { id: businessId }, select: { tier: true } });
  const maxTasks = getMaxTasks(normalizeTier(business?.tier));
  if (maxTasks !== null) {
    const openCount = await db.task.count({
      where: { businessId, status: { notIn: ["COMPLETED", "CANCELED"] } },
    });
    if (openCount >= maxTasks) {
      throw new ServiceError(
        `מנוי חינמי מוגבל ל-${maxTasks} משימות פתוחות. שדרג לבייסיק כדי להוסיף עוד.`,
        "VALIDATION",
        { code: "LIMIT_REACHED" }
      );
    }
  }

  if (!input.title?.trim()) throw new ServiceError("Missing required field: title", "VALIDATION");
  if (input.title.length > 500) throw new ServiceError("כותרת משימה ארוכה מדי (מקסימום 500 תווים)", "VALIDATION");
  if (input.description && input.description.length > 5000) throw new ServiceError("תיאור משימה ארוך מדי (מקסימום 5000 תווים)", "VALIDATION");
  if (input.category && !VALID_CATEGORIES.includes(input.category)) throw new ServiceError("Invalid category value", "VALIDATION");
  if (input.priority && !["LOW", "MEDIUM", "HIGH", "URGENT"].includes(input.priority)) throw new ServiceError("Invalid priority value", "VALIDATION");
  if (input.status && !VALID_STATUSES.includes(input.status)) throw new ServiceError("Invalid status value", "VALIDATION");

  const safeTitle = sanitizeName(input.title) || input.title.trim();

  return db.task.create({
    data: {
      businessId, title: safeTitle,
      description: input.description,
      category: (input.category || "GENERAL") as "GENERAL",
      priority: (input.priority || "MEDIUM") as "MEDIUM",
      status: (input.status || "OPEN") as "OPEN",
      dueAt: input.dueAt ? new Date(input.dueAt) : undefined,
      dueDate: input.dueDate ? new Date(input.dueDate) : undefined,
      relatedEntityType: input.relatedEntityType || undefined,
      relatedEntityId: input.relatedEntityId || undefined,
    },
  });
}

export interface UpdateTaskInput {
  title?: string;
  description?: string | null;
  category?: string;
  priority?: string;
  status?: string;
  dueAt?: string | null;
  dueDate?: string | null;
  relatedEntityType?: string | null;
  relatedEntityId?: string | null;
  reminderEnabled?: boolean;
}

export async function updateTask(
  businessId: string,
  db: DbClient,
  taskId: string,
  input: UpdateTaskInput,
  userId: string
) {
  const existing = await db.task.findFirst({
    where: { id: taskId, businessId },
    select: { id: true, status: true, relatedEntityType: true, relatedEntityId: true },
  });
  if (!existing) throw new ServiceError("Task not found", "NOT_FOUND");

  // Input validation (match createTask)
  if (input.title !== undefined) {
    if (!input.title.trim()) throw new ServiceError("Missing required field: title", "VALIDATION");
    if (input.title.length > 500) throw new ServiceError("כותרת משימה ארוכה מדי (מקסימום 500 תווים)", "VALIDATION");
  }
  if (input.description && input.description.length > 5000) throw new ServiceError("תיאור משימה ארוך מדי (מקסימום 5000 תווים)", "VALIDATION");
  if (input.category !== undefined && input.category && !VALID_CATEGORIES.includes(input.category)) throw new ServiceError("Invalid category value", "VALIDATION");
  if (input.priority !== undefined && input.priority && !["LOW", "MEDIUM", "HIGH", "URGENT"].includes(input.priority)) throw new ServiceError("Invalid priority value", "VALIDATION");
  if (input.status !== undefined && input.status && !VALID_STATUSES.includes(input.status)) throw new ServiceError("Invalid status value", "VALIDATION");

  const { title, description, category, priority, status, dueAt, dueDate, relatedEntityType, relatedEntityId, reminderEnabled } = input;

  const isCompleting = status === "COMPLETED" && existing.status !== "COMPLETED";
  const isReopening = status !== undefined && status !== "COMPLETED" && existing.status === "COMPLETED";

  const safeTitle = title !== undefined ? (sanitizeName(title) || title.trim()) : undefined;

  const task = await db.task.update({
    where: { id: taskId, businessId },
    data: {
      ...(safeTitle !== undefined && { title: safeTitle }),
      ...(description !== undefined && { description }),
      ...(category !== undefined && { category: category as "GENERAL" }),
      ...(priority !== undefined && { priority: priority as "MEDIUM" }),
      ...(status !== undefined && { status: status as "OPEN" }),
      ...(dueAt !== undefined && { dueAt: dueAt ? new Date(dueAt) : null }),
      ...(dueDate !== undefined && { dueDate: dueDate ? new Date(dueDate) : null }),
      ...(relatedEntityType !== undefined && { relatedEntityType }),
      ...(relatedEntityId !== undefined && { relatedEntityId }),
      ...(reminderEnabled !== undefined && { reminderEnabled }),
      ...(isCompleting && { completedAt: new Date() }),
      ...(isReopening && { completedAt: null }),
    },
  });

  // Sync back to lead if follow-up task
  if (existing.relatedEntityType === "LEAD" && existing.relatedEntityId) {
    if (isCompleting) {
      await db.lead.updateMany({
        where: { id: existing.relatedEntityId, followUpTaskId: taskId, businessId },
        data: { followUpStatus: "completed" },
      });
    } else if (isReopening) {
      await db.lead.updateMany({
        where: { id: existing.relatedEntityId, followUpTaskId: taskId, businessId },
        data: { followUpStatus: "pending" },
      });
    }
  }

  // Audit log (fire-and-forget — route responsibility, but we compute the label)
  const auditAction = isCompleting ? "COMPLETED" : isReopening ? "REOPENED" :
    status === "CANCELED" ? "CANCELED" : "UPDATED";
  db.taskAuditLog.create({
    data: { taskId, action: auditAction, userId, payload: JSON.stringify({ status, title, priority }) },
  }).catch((err) => console.error("Audit log error:", err));

  return task;
}

export async function getTask(businessId: string, db: DbClient, taskId: string) {
  return db.task.findFirst({ where: { id: taskId, businessId } });
}

export async function deleteTask(businessId: string, db: DbClient, taskId: string, userId: string) {
  const existing = await db.task.findFirst({
    where: { id: taskId, businessId },
    select: { id: true, title: true, relatedEntityType: true, relatedEntityId: true },
  });
  if (!existing) throw new ServiceError("Task not found", "NOT_FOUND");

  if (existing.relatedEntityType === "LEAD" && existing.relatedEntityId) {
    await db.lead.updateMany({
      where: { id: existing.relatedEntityId, followUpTaskId: taskId, businessId },
      data: { nextFollowUpAt: null, followUpTaskId: null, followUpStatus: "pending" },
    });
  }

  await db.taskAuditLog.create({
    data: { taskId, action: "DELETED", userId, payload: JSON.stringify({ title: existing.title }) },
  });

  await db.task.delete({ where: { id: taskId, businessId } });
  return existing;
}

/** Append a note to a customer's timeline (used by MCP add_client_note tool). */
export async function addCustomerNote(
  businessId: string,
  db: DbClient,
  customerId: string,
  note: string
) {
  if (!note || !note.trim()) throw new ServiceError("הערה ריקה", "VALIDATION");
  if (note.length > 2000) throw new ServiceError("הערה ארוכה מדי (מקסימום 2000 תווים)", "VALIDATION");

  const customer = await db.customer.findFirst({
    where: { id: customerId, businessId },
    select: { id: true, name: true },
  });
  if (!customer) throw new ServiceError("לקוח לא נמצא", "NOT_FOUND");

  await db.timelineEvent.create({
    data: {
      type: "MANUAL_NOTE",
      description: note.trim(),
      businessId,
      customerId,
    },
  });

  return { customerId, note: note.trim() };
}
