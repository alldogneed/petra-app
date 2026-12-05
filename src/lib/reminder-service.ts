import { prisma } from "@/lib/prisma";
import { vocab } from "@/lib/verticals/vocab";
import { getBusinessVertical } from "@/lib/verticals/server";
import { interpolateTemplate } from "@/lib/whatsapp";
import { REMINDER_TEMPLATES } from "@/lib/training-groups";
import { hasFeatureWithOverrides } from "@/lib/feature-flags";
import { toWhatsAppPhone } from "@/lib/utils";
import { customerContactPhoneOf, DEFAULT_MEETING_LABEL } from "@/lib/business-contact";
import { buildTemplateChain, type TemplateStep } from "@/lib/whatsapp-template-chain";
import { LEAD_MEETING_ENTITY, LEAD_MEETING_REMINDER_HOURS, SALES_CALL_REMINDER_HOURS, isSalesCallMeeting } from "@/lib/lead-meetings";
import { voiceAgentActiveFor } from "@/lib/alldog/config";

// ─── Meta template chains ────────────────────────────────────────────────────
//
// Every automated customer send goes out through an ORDERED chain of Meta
// template names (see src/lib/whatsapp-template-chain.ts): the first name Meta
// accepts wins, rejected names are skipped, free text is the last resort.
// Newest UTILITY-category template FIRST, older (MARKETING) names after it —
// never replace an older name, only prepend. All names live here.
export const META_TEMPLATES = {
  /** {{1}} name · {{2}} date · {{3}} time · {{4}} service · ({{5}} business phone — v2 only) */
  appointmentReminder: ["petra_appointment_reminder_v2", "petra_appointment_reminder"],
  /** {{1}} name · {{2}} service · {{3}} business phone */
  leadFollowup: ["petra_lead_followup_notice", "petra_lead_followup"],
  /** {{1}} name · {{2}} pet · ({{3}} business phone — v2 only) */
  boardingCheckout: ["petra_boarding_checkout_v2", "petra_boarding_checkout"],
  /** {{1}} name · {{2}} pet · ({{3}} business phone — stay_summary / v2 only) */
  boardingThankYou: ["petra_boarding_stay_summary", "petra_boarding_thank_you_v2", "petra_boarding_thank_you"],
  /** Reuses the appointment reminder templates: {{4}} carries the dog name */
  trainingSessionReminder: ["petra_appointment_reminder_v2", "petra_appointment_reminder"],
  /** {{1}} name · {{2}} date · {{3}} time · {{4}} service · ({{5}} business phone — v2 only) */
  appointmentConfirmation: ["petra_appointment_confirmation_v2", "petra_appointment_confirmation"],
  /**
   * {{1}} name · {{2}} pet · {{3}} business phone — the "how is the dog doing" check-in
   * after an appointment. Until Meta approves it the step is rejected and skipped, and the
   * follow-up falls back to free text (24h window only), exactly as before.
   */
  appointmentFollowup: ["petra_appointment_followup"],
  /** Catalog templates (src/lib/meta-template-catalog.ts) — params documented there. */
  bookingRequestReceived: ["petra_booking_request_received"],
  bookingDeclined: ["petra_booking_declined"],
  contractToSign: ["petra_contract_to_sign"],
  vaccinationReminder: ["petra_vaccination_reminder"],
  petBirthday: ["petra_pet_birthday"],
  /**
   * Hand-made, approved (not in the catalog): {{1}} name · {{2}} service · {{3}} total ·
   * {{4}} payment link · {{5}} business phone. Automatic send (payment-request.ts) + the
   * order dialog's "שלח מהמספר של פטרה" (נדב 4/12/2026).
   */
  paymentRequest: ["petra_payment_request"],
  /** "generic" vertical twins of appointmentReminder / appointmentConfirmation (same params as v2) — adaptChainForVertical() */
  genericMeetingReminder: ["petra_meeting_reminder"],
  genericMeetingConfirmation: ["petra_meeting_confirmation"],
  /** Voice-agent phone sales call (catalog): confirmation {{1}} business · {{2}} rep · {{3}} date · {{4}} time · {{5}} phone */
  salesCallConfirmation: ["petra_sales_call_confirmation"],
  /** reminder {{1}} business · {{2}} when ("היום בשעה 10:20") · {{3}} rep · {{4}} phone */
  salesCallReminder: ["petra_sales_call_reminder"],
} as const;

const single = (name: string, params: string[]): TemplateStep[] => buildTemplateChain([{ name, params }]);

/** Greeting emoji of the default free-text bodies: 🐾 for dogs (unchanged), 🙂 for "generic". */
function petEmoji(vertical: string | null | undefined): string {
  return vocab("messages.greeting_emoji", { vertical });
}

/** {{1}} name · {{2}} service · {{3}} date · {{4}} time · {{5}} business name */
export function bookingRequestReceivedChain(p: { customerName: string; serviceName: string; date: string; time: string; businessName: string }): TemplateStep[] {
  return single(META_TEMPLATES.bookingRequestReceived[0], [p.customerName, p.serviceName || "התור", p.date, p.time, p.businessName]);
}

/** {{1}} name · {{2}} date · {{3}} time · {{4}} business name */
export function bookingDeclinedChain(p: { customerName: string; date: string; time: string; businessName: string }): TemplateStep[] {
  return single(META_TEMPLATES.bookingDeclined[0], [p.customerName, p.date, p.time, p.businessName]);
}

/** {{1}} name · {{2}} business name · {{3}} sign URL */
export function contractToSignChain(p: { customerName: string; businessName: string; signUrl: string }): TemplateStep[] {
  return single(META_TEMPLATES.contractToSign[0], [p.customerName, p.businessName, p.signUrl]);
}

/** {{1}} name · {{2}} vaccine · {{3}} pet · {{4}} expiry date */
export function vaccinationReminderChain(p: { customerName: string; vaccineLabel: string; petName: string; expiry: string }): TemplateStep[] {
  return single(META_TEMPLATES.vaccinationReminder[0], [p.customerName, p.vaccineLabel, p.petName, p.expiry]);
}

/** {{1}} name · {{2}} service · {{3}} total · {{4}} link(s) · {{5}} phone (see payment-request-template.ts) */
export function paymentRequestChain(params: string[]): TemplateStep[] {
  return single(META_TEMPLATES.paymentRequest[0], params);
}

/** {{1}} pet · {{2}} age sentence · {{3}} business name */
export function petBirthdayChain(p: { petName: string; ageSentence: string; businessName: string }): TemplateStep[] {
  return single(META_TEMPLATES.petBirthday[0], [p.petName, p.ageSentence, p.businessName]);
}

/** Steps whose params contain an empty string are dropped (Meta rejects empty params). */
export function appointmentReminderChain(p: { customerName: string; date: string; time: string; serviceName: string; businessPhone: string }): TemplateStep[] {
  const [v2, legacy] = META_TEMPLATES.appointmentReminder;
  return buildTemplateChain([
    { name: v2, params: [p.customerName, p.date, p.time, p.serviceName, p.businessPhone] },
    { name: legacy, params: [p.customerName, p.date, p.time, p.serviceName] },
  ]);
}

/**
 * Sent right when an appointment is booked — usually to a customer who has not
 * messaged the business in 24h, so a free-text body (e.g. a business's custom
 * confirmation text) only works as the last fallback (Meta 131047 otherwise).
 */
export function appointmentConfirmationChain(p: { customerName: string; date: string; time: string; serviceName: string; businessPhone: string }): TemplateStep[] {
  const [v2, legacy] = META_TEMPLATES.appointmentConfirmation;
  return buildTemplateChain([
    { name: v2, params: [p.customerName, p.date, p.time, p.serviceName, p.businessPhone] },
    { name: legacy, params: [p.customerName, p.date, p.time, p.serviceName] },
  ]);
}

export interface SalesCallMessageInput {
  businessName: string;
  repName: string;
  /** Customer first name for the older appointment templates; "" drops those steps (no wrong / placeholder name). */
  customerName: string;
  date: string;     // "יום ראשון 15/11"
  time: string;     // "10:20"
  /** Spoken "when" for the reminder: "היום בשעה 10:20". */
  when: string;
  phone: string;
}

/** "שיחה טלפונית עם רחלי מ-AllDog" — {{4}} of the older appointment templates. */
export function salesCallServiceLabel(p: { repName: string; businessName: string }): string {
  return `שיחה טלפונית עם ${p.repName} מ-${p.businessName}`;
}

/**
 * Sales-call confirmation: the new neutral template first, then the approved appointment-confirmation
 * templates with the service "שיחה טלפונית עם <rep> מ-<business>" (rule #26 — prepend, never replace).
 */
export function salesCallConfirmationChain(p: SalesCallMessageInput): TemplateStep[] {
  const service = salesCallServiceLabel(p);
  const [v2, legacy] = META_TEMPLATES.appointmentConfirmation;
  return buildTemplateChain([
    { name: META_TEMPLATES.salesCallConfirmation[0], params: [p.businessName, p.repName, p.date, p.time, p.phone] },
    { name: v2, params: [p.customerName, p.date, p.time, service, p.phone] },
    { name: legacy, params: [p.customerName, p.date, p.time, service] },
  ]);
}

/** Sales-call reminder: the new neutral template first, then the approved appointment-reminder templates. */
export function salesCallReminderChain(p: SalesCallMessageInput): TemplateStep[] {
  const service = salesCallServiceLabel(p);
  const [v2, legacy] = META_TEMPLATES.appointmentReminder;
  return buildTemplateChain([
    { name: META_TEMPLATES.salesCallReminder[0], params: [p.businessName, p.when, p.repName, p.phone] },
    { name: v2, params: [p.customerName, p.date, p.time, service, p.phone] },
    { name: legacy, params: [p.customerName, p.date, p.time, service] },
  ]);
}

/** Free-text confirmation used only when every template fails and no custom text is set. */
export function defaultConfirmationText(p: { customerName: string; date: string; time: string; serviceName: string }): string {
  return `שלום ${p.customerName}, התור שלך ל${p.serviceName} נקבע ל${p.date} בשעה ${p.time}. נתראה!`;
}

export function leadFollowupChain(p: { leadName: string; serviceName: string; businessPhone: string }): TemplateStep[] {
  return buildTemplateChain(
    META_TEMPLATES.leadFollowup.map((name) => ({ name, params: [p.leadName, p.serviceName, p.businessPhone] }))
  );
}

export function boardingCheckoutChain(p: { customerName: string; petName: string; businessPhone: string }): TemplateStep[] {
  const [v2, legacy] = META_TEMPLATES.boardingCheckout;
  return buildTemplateChain([
    { name: v2, params: [p.customerName, p.petName, p.businessPhone] },
    { name: legacy, params: [p.customerName, p.petName] },
  ]);
}

export function boardingThankYouChain(p: { customerName: string; petName: string; businessPhone: string }): TemplateStep[] {
  const [summary, v2, legacy] = META_TEMPLATES.boardingThankYou;
  return buildTemplateChain([
    { name: summary, params: [p.customerName, p.petName, p.businessPhone] },
    { name: v2, params: [p.customerName, p.petName, p.businessPhone] },
    { name: legacy, params: [p.customerName, p.petName] },
  ]);
}

/** Pet is optional on an appointment — a generic word keeps the template step valid. */
export function appointmentFollowupChain(p: { customerName: string; petName: string | null | undefined; businessPhone: string; vertical?: string | null }): TemplateStep[] {
  // {{2}} fallback: dogs "הכלב שלכם" (unchanged); generic "את/ה" ("איך את/ה מרגיש/ה…").
  const subject = p.petName?.trim() || vocab("messages.followup_subject", { vertical: p.vertical });
  return buildTemplateChain(
    META_TEMPLATES.appointmentFollowup.map((name) => ({
      name,
      params: [p.customerName, subject, p.businessPhone],
    }))
  );
}

export function trainingSessionReminderChain(p: { customerName: string; date: string; time: string; dogName: string; businessPhone: string }): TemplateStep[] {
  const [v2, legacy] = META_TEMPLATES.trainingSessionReminder;
  return buildTemplateChain([
    { name: v2, params: [p.customerName, p.date, p.time, p.dogName, p.businessPhone] },
    { name: legacy, params: [p.customerName, p.date, p.time, p.dogName] },
  ]);
}

// ─── Appointment reminder scheduling ─────────────────────────────────────────

/** UTC offset string for Asia/Jerusalem at the given instant, e.g. "+02:00" / "+03:00" */
function jerusalemOffset(date: Date): string {
  const parts = new Intl.DateTimeFormat("en", {
    timeZone: "Asia/Jerusalem",
    timeZoneName: "shortOffset",
  }).formatToParts(date);
  const tzPart = parts.find((p) => p.type === "timeZoneName")?.value ?? "GMT+2";
  const match = tzPart.match(/GMT([+-])(\d+)(?::(\d+))?/);
  if (!match) return "+02:00";
  return `${match[1]}${String(match[2]).padStart(2, "0")}:${String(match[3] ?? "0").padStart(2, "0")}`;
}

/**
 * True UTC instant of an Israel-local wall time.
 * `date` carries the calendar day (stored as midnight UTC), `timeHHmm` is Israel local.
 * Computing this with Date.setHours() on the server would use the server TZ (UTC on
 * Vercel) and shift every reminder ~3 hours late.
 */
export function israelDateTime(date: Date, timeHHmm: string): Date {
  const dayStr = date.toISOString().slice(0, 10);
  return new Date(`${dayStr}T${timeHHmm}:00${jerusalemOffset(date)}`);
}

interface AppointmentForReminder {
  id: string;
  businessId: string;
  customerId: string;
  date: Date;
  startTime: string; // "HH:mm"
  service: { name: string } | null;
  customer: { name: string };
  pet?: { name: string } | null;
}

/**
 * Schedule a WhatsApp reminder 48h before an appointment.
 * Returns the created ScheduledMessage or null if the send time is in the past.
 * Idempotent — skips creation if a PENDING reminder already exists for this appointment.
 */
export async function scheduleAppointmentReminder(appt: AppointmentForReminder) {
  // Check business WhatsApp reminder settings
  const bizSettings = await prisma.business.findUnique({
    where: { id: appt.businessId },
    select: { whatsappRemindersEnabled: true, whatsappReminderLeadHours: true, phone: true, customerContactPhone: true, tier: true, featureOverrides: true },
  });
  if (!bizSettings?.whatsappRemindersEnabled) return null;
  // Enforce tier gate: WhatsApp reminders require BASIC+ (basic, groomer, pro, service_dog)
  const overrides = (bizSettings.featureOverrides as Record<string, boolean> | null) ?? null;
  if (!hasFeatureWithOverrides(bizSettings.tier, "whatsapp_reminders", overrides)) return null;

  const apptDatetime = israelDateTime(appt.date, appt.startTime);

  // Look up active appointment_reminder rule for this business
  const rule = await prisma.automationRule.findFirst({
    where: { businessId: appt.businessId, trigger: "appointment_reminder", isActive: true },
    include: {
      template: { select: { body: true } },
      business: { select: { phone: true, customerContactPhone: true } },
    },
  });

  // Compute sendAt using rule offset (hours) or business setting
  const offsetHours = rule?.triggerOffset ?? bizSettings.whatsappReminderLeadHours ?? 48;
  const sendAt = new Date(apptDatetime.getTime() - offsetHours * 60 * 60 * 1000);
  if (sendAt <= new Date()) return null;

  // Deduplicate: skip if a pending reminder already exists
  const existing = await prisma.scheduledMessage.findFirst({
    where: {
      relatedEntityType: "APPOINTMENT",
      relatedEntityId: appt.id,
      status: "PENDING",
    },
  });
  if (existing) return null;

  const formattedDate = new Intl.DateTimeFormat("he-IL", {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone: "Asia/Jerusalem",
  }).format(apptDatetime);

  let body: string;
  if (rule?.template?.body) {
    body = interpolateTemplate(rule.template.body, {
      customerName: appt.customer.name,
      petName: appt.pet?.name ?? "",
      date: formattedDate,
      time: appt.startTime,
      serviceName: appt.service?.name?.trim() || DEFAULT_MEETING_LABEL,
      businessPhone: customerContactPhoneOf(rule.business) ?? "",
    });
  } else {
    const petPart = appt.pet ? ` עם ${appt.pet.name}` : "";
    const bizPhone = customerContactPhoneOf(rule?.business) ?? customerContactPhoneOf(bizSettings) ?? "";
    const footer = `\n\n_הודעה אוטומטית – אין להשיב להודעה זו.\nלפניות ויצירת קשר ישיר עם בית העסק: ${bizPhone}_`;
    body = `שלום ${appt.customer.name}! ${petEmoji(await getBusinessVertical(appt.businessId))}\n\nתזכורת לתור שלך ב-${formattedDate} בשעה ${appt.startTime}.${appt.service?.name ? `\nשירות: ${appt.service.name}${petPart}.` : petPart ? `\n${DEFAULT_MEETING_LABEL}${petPart}.` : ""}\n\nנתראה! 😊${footer}`;
  }

  // Ordered template chain: _v2 (footer phone param) first, original 4-param template
  // second. A step with an empty param (no business phone) is dropped by the builder.
  const contactPhone = (customerContactPhoneOf(rule?.business) ?? customerContactPhoneOf(bizSettings) ?? "").trim();
  const templateChain = appointmentReminderChain({
    customerName: appt.customer.name,
    date: formattedDate,
    time: appt.startTime,
    serviceName: appt.service?.name?.trim() || DEFAULT_MEETING_LABEL,
    businessPhone: contactPhone,
  });

  return prisma.scheduledMessage.create({
    data: {
      businessId: appt.businessId,
      customerId: appt.customerId,
      channel: "whatsapp",
      templateKey: rule ? `automation-rule-${rule.id}` : "appointment_reminder_48h",
      payloadJson: JSON.stringify({ body, flow: "appointment_reminder", templateChain }),
      sendAt,
      status: "PENDING",
      relatedEntityType: "APPOINTMENT",
      relatedEntityId: appt.id,
    },
  });
}

/**
 * Schedule a follow-up WhatsApp message AFTER an appointment (opt-in).
 * Only fires if the business has an active `appointment_followup` AutomationRule —
 * there is no fallback (unlike the pre-appointment reminder). Sends `triggerOffset`
 * hours after the appointment start (default 24h). Uses relatedEntityType
 * "APPOINTMENT_FOLLOWUP" so it never collides with the pre-appointment reminder.
 */
/** A follow-up for an appointment marked completed late is still sent, up to this long after it. */
export const FOLLOWUP_LATE_COMPLETION_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Small delay so a mistaken "completed" click can be undone before the message goes out. */
const FOLLOWUP_LATE_DELAY_MS = 10 * 60 * 1000;

/**
 * When the follow-up should go out. Normally appointment start + offset. On completion
 * (`fromCompletion`), if that moment already passed but the appointment is recent, send
 * shortly after the completion instead of silently dropping it. null = don't schedule.
 */
export function followupSendAt(
  apptStart: Date,
  offsetHours: number,
  now: Date,
  fromCompletion: boolean
): Date | null {
  const planned = new Date(apptStart.getTime() + offsetHours * 60 * 60 * 1000);
  if (planned > now) return planned;
  if (!fromCompletion) return null;
  if (now.getTime() - apptStart.getTime() > FOLLOWUP_LATE_COMPLETION_WINDOW_MS) return null;
  return new Date(now.getTime() + FOLLOWUP_LATE_DELAY_MS);
}

export async function scheduleAppointmentFollowup(
  appt: AppointmentForReminder,
  opts: { fromCompletion?: boolean } = {}
) {
  const bizSettings = await prisma.business.findUnique({
    where: { id: appt.businessId },
    select: { whatsappRemindersEnabled: true, phone: true, customerContactPhone: true, tier: true, featureOverrides: true },
  });
  if (!bizSettings?.whatsappRemindersEnabled) return null;
  const overrides = (bizSettings.featureOverrides as Record<string, boolean> | null) ?? null;
  if (!hasFeatureWithOverrides(bizSettings.tier, "whatsapp_reminders", overrides)) return null;

  // Follow-up is opt-in: requires an active appointment_followup rule.
  const rule = await prisma.automationRule.findFirst({
    where: { businessId: appt.businessId, trigger: "appointment_followup", isActive: true },
    include: {
      template: { select: { body: true } },
      business: { select: { phone: true, customerContactPhone: true } },
    },
  });
  if (!rule) return null;

  const apptDatetime = israelDateTime(appt.date, appt.startTime);

  const offsetHours = rule.triggerOffset ?? 24;
  const sendAt = followupSendAt(apptDatetime, offsetHours, new Date(), opts.fromCompletion === true);
  if (!sendAt) return null;

  // Dedup on the follow-up entity type (distinct from the pre-appointment reminder):
  // one pending or already-sent follow-up per appointment.
  const existing = await prisma.scheduledMessage.findFirst({
    where: {
      relatedEntityType: "APPOINTMENT_FOLLOWUP",
      relatedEntityId: appt.id,
      status: { in: ["PENDING", "SENT"] },
    },
  });
  if (existing) return null;

  const formattedDate = new Intl.DateTimeFormat("he-IL", {
    weekday: "long", day: "numeric", month: "long", timeZone: "Asia/Jerusalem",
  }).format(apptDatetime);
  const bizPhone = customerContactPhoneOf(rule.business) ?? customerContactPhoneOf(bizSettings) ?? "";

  let body: string;
  if (rule.template?.body) {
    body = interpolateTemplate(rule.template.body, {
      customerName: appt.customer.name,
      petName: appt.pet?.name ?? "",
      date: formattedDate,
      time: appt.startTime,
      serviceName: appt.service?.name?.trim() || DEFAULT_MEETING_LABEL,
      businessPhone: bizPhone,
    });
  } else {
    const petPart = appt.pet ? ` של ${appt.pet.name}` : "";
    const footer = `\n\n_הודעה אוטומטית – אין להשיב להודעה זו.\nלפניות ויצירת קשר ישיר עם בית העסק: ${bizPhone}_`;
    body = `שלום ${appt.customer.name}! ${petEmoji(await getBusinessVertical(appt.businessId))}\n\nתודה שהגעתם${petPart}. מקווים שהיה מעולה!\nנשמח לשמוע איך הולך, ואם יש שאלות אנחנו כאן.${footer}`;
  }

  return prisma.scheduledMessage.create({
    data: {
      businessId: appt.businessId,
      customerId: appt.customerId,
      channel: "whatsapp",
      templateKey: `automation-rule-${rule.id}`,
      payloadJson: JSON.stringify({
        body,
        flow: "appointment_followup",
        templateChain: appointmentFollowupChain({
          customerName: appt.customer.name,
          petName: appt.pet?.name,
          businessPhone: bizPhone,
          vertical: await getBusinessVertical(appt.businessId),
        }),
      }),
      sendAt,
      status: "PENDING",
      relatedEntityType: "APPOINTMENT_FOLLOWUP",
      relatedEntityId: appt.id,
    },
  });
}

/**
 * Cancel only the pre-appointment reminder (appointment completed — the follow-up stays).
 */
export async function cancelAppointmentPreReminder(appointmentId: string) {
  return prisma.scheduledMessage.updateMany({
    where: { relatedEntityType: "APPOINTMENT", relatedEntityId: appointmentId, status: "PENDING" },
    data: { status: "CANCELED" },
  });
}

/**
 * Cancel all pending reminders for an appointment (pre-appointment reminder AND
 * post-appointment follow-up).
 */
export async function cancelAppointmentReminders(appointmentId: string) {
  return prisma.scheduledMessage.updateMany({
    where: {
      relatedEntityType: { in: ["APPOINTMENT", "APPOINTMENT_FOLLOWUP"] },
      relatedEntityId: appointmentId,
      status: "PENDING",
    },
    data: { status: "CANCELED" },
  });
}

/**
 * Cancel existing reminders and reschedule both the pre-appointment reminder and
 * the post-appointment follow-up (call when date/time changes).
 */
export async function rescheduleAppointmentReminder(appt: AppointmentForReminder) {
  await cancelAppointmentReminders(appt.id);
  const reminder = await scheduleAppointmentReminder(appt);
  await scheduleAppointmentFollowup(appt).catch((err) =>
    console.error("scheduleAppointmentFollowup (reschedule) failed (non-critical):", err)
  );
  return reminder;
}

// ─── Lead follow-up scheduling ────────────────────────────────────────────────

interface LeadForFollowup {
  id: string;
  businessId: string;
  name: string;
  phone: string | null | undefined;
  requestedService?: string | null;
  /** If the lead is already linked to a customer it is considered converted — no follow-up. */
  customerId?: string | null;
}

/**
 * Schedule a follow-up WhatsApp message X hours after a lead is created (opt-in).
 * Only fires if the business has an active `lead_followup` AutomationRule — no
 * fallback (same pattern as scheduleAppointmentFollowup / scheduleBoardingThankYou).
 * Sends `triggerOffset` hours after creation (default 24h). Uses relatedEntityType
 * "LEAD_FOLLOWUP"; the send-time guard in scheduled-messages.ts cancels the message
 * if the lead was won/lost/converted/deleted before sendAt.
 */
export async function scheduleLeadFollowup(lead: LeadForFollowup) {
  if (!lead.phone?.trim()) return null; // no phone → nothing to send
  if (lead.customerId) return null;     // already converted to a customer → no follow-up

  const bizSettings = await prisma.business.findUnique({
    where: { id: lead.businessId },
    select: { whatsappRemindersEnabled: true, phone: true, customerContactPhone: true, tier: true, featureOverrides: true },
  });
  if (!bizSettings?.whatsappRemindersEnabled) return null;
  const overrides = (bizSettings.featureOverrides as Record<string, boolean> | null) ?? null;
  if (!hasFeatureWithOverrides(bizSettings.tier, "whatsapp_reminders", overrides)) return null;

  // Opt-in: requires an active lead_followup rule — no rule, no message.
  const rule = await prisma.automationRule.findFirst({
    where: { businessId: lead.businessId, trigger: "lead_followup", isActive: true },
    include: {
      template: { select: { body: true } },
      business: { select: { phone: true, customerContactPhone: true } },
    },
  });
  if (!rule) return null;

  const offsetHours = rule.triggerOffset ?? 24;
  const sendAt = new Date(Date.now() + offsetHours * 60 * 60 * 1000);

  // Deduplicate: one pending follow-up per lead
  const existing = await prisma.scheduledMessage.findFirst({
    where: { relatedEntityType: "LEAD_FOLLOWUP", relatedEntityId: lead.id, status: "PENDING" },
  });
  if (existing) return null;

  const to = toWhatsAppPhone(lead.phone);
  if (!to) return null;

  // Abuse guards — the public lead webhook can create unlimited NEW leads, so the
  // per-lead dedup above is not enough on its own:
  // (a) one pending follow-up per destination phone per business — repeated
  //     submissions of the same phone must not queue N messages to it;
  // (b) hourly cap per business on newly queued follow-ups, so a webhook flood
  //     cannot amplify into mass WhatsApp sends (Meta cost + WABA quality risk).
  const pendingToSamePhone = await prisma.scheduledMessage.findFirst({
    where: {
      businessId: lead.businessId,
      relatedEntityType: "LEAD_FOLLOWUP",
      status: "PENDING",
      payloadJson: { contains: `"to":"${to}"` },
    },
  });
  if (pendingToSamePhone) return null;

  const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
  const queuedLastHour = await prisma.scheduledMessage.count({
    where: {
      businessId: lead.businessId,
      relatedEntityType: "LEAD_FOLLOWUP",
      createdAt: { gte: oneHourAgo },
    },
  });
  if (queuedLastHour >= 30) {
    console.warn(`[LeadFollowup] hourly cap reached for business ${lead.businessId}, skipping`);
    return null;
  }

  const contactPhone = (customerContactPhoneOf(rule.business) ?? customerContactPhoneOf(bizSettings) ?? "").trim();

  let body: string;
  if (rule.template?.body) {
    body = interpolateTemplate(rule.template.body, {
      customerName: lead.name,
      // Starter body reads "פנייתך לגבי {serviceName}" — an empty service (e.g.
      // Paycall missed-call leads) must not render "לגבי  ונשמח"; use the same
      // fallback as the Meta template params.
      serviceName: lead.requestedService?.trim() || "השירות שלנו",
      businessPhone: contactPhone,
    });
  } else {
    const servicePart = lead.requestedService?.trim() ? ` לגבי ${lead.requestedService.trim()}` : "";
    const footer = `\n\n_הודעה אוטומטית – אין להשיב להודעה זו.\nלפניות ויצירת קשר ישיר עם בית העסק: ${contactPhone}_`;
    body = `שלום ${lead.name}! ${petEmoji(await getBusinessVertical(lead.businessId))}\n\nקיבלנו את פנייתך${servicePart} ונשמח לעזור!\nנחזור אליך בהקדם.${footer}`;
  }

  // Ordered chain: UTILITY notice first, legacy MARKETING template second. Both
  // need the business phone — with no phone the builder drops them (Meta rejects
  // empty params) and the message goes out as free text, exactly as before.
  const templateChain = leadFollowupChain({
    leadName: lead.name,
    serviceName: lead.requestedService?.trim() || "השירות שלנו",
    businessPhone: contactPhone,
  });

  return prisma.scheduledMessage.create({
    data: {
      businessId: lead.businessId,
      customerId: null,
      channel: "whatsapp",
      templateKey: `automation-rule-${rule.id}`,
      payloadJson: JSON.stringify({ body, to, flow: "lead_followup", templateChain }),
      sendAt,
      status: "PENDING",
      relatedEntityType: "LEAD_FOLLOWUP",
      relatedEntityId: lead.id,
    },
  });
}

/**
 * Cancel a pending lead follow-up (call when the lead is won, lost, converted,
 * or deleted before the follow-up fires).
 */
export async function cancelLeadFollowup(leadId: string) {
  return prisma.scheduledMessage.updateMany({
    where: { relatedEntityType: "LEAD_FOLLOWUP", relatedEntityId: leadId, status: "PENDING" },
    data: { status: "CANCELED" },
  });
}

// ─── Lead meeting reminder (lead is not a customer yet) ─────────────────────

interface LeadMeetingForReminder {
  id: string;
  businessId: string;
  date: Date;
  startTime: string; // "HH:mm" Israel local
  location: string | null;
  lead: { name: string; phone: string | null; customerId: string | null };
  service: { name: string } | null;
}

/**
 * WhatsApp reminder before a meeting booked with a LEAD. Same gates as the
 * appointment reminder (whatsappRemindersEnabled + whatsapp_reminders tier), on by
 * default; an active `lead_meeting_reminder` rule overrides the offset and the text.
 * Sent to the lead's phone (payload `to`, no customer). Reuses the approved
 * appointment-reminder templates — {{4}} carries the service / "הפגישה שלנו" (item 40.4).
 * Idempotent: one PENDING reminder per meeting.
 */
export async function scheduleLeadMeetingReminder(meeting: LeadMeetingForReminder) {
  if (meeting.lead.customerId) return null; // already a customer
  const to = meeting.lead.phone ? toWhatsAppPhone(meeting.lead.phone) : null;
  if (!to) return null;

  const bizSettings = await prisma.business.findUnique({
    where: { id: meeting.businessId },
    select: { whatsappRemindersEnabled: true, phone: true, customerContactPhone: true, tier: true, featureOverrides: true },
  });
  if (!bizSettings?.whatsappRemindersEnabled) return null;
  const overrides = (bizSettings.featureOverrides as Record<string, boolean> | null) ?? null;
  if (!hasFeatureWithOverrides(bizSettings.tier, "whatsapp_reminders", overrides)) return null;

  const rule = await prisma.automationRule.findFirst({
    where: { businessId: meeting.businessId, trigger: "lead_meeting_reminder", isActive: true },
    include: { template: { select: { body: true } }, business: { select: { phone: true, customerContactPhone: true } } },
  });

  // A voice-agent phone sales call: 2 hours before, its own template chain, templates only — ONLY for
  // AllDog with the voice-agent flag on. Any other business with the same location: unchanged.
  const salesCall = isSalesCallMeeting(meeting) && voiceAgentActiveFor(meeting.businessId);

  const meetingAt = israelDateTime(meeting.date, meeting.startTime);
  const offsetHours = salesCall ? SALES_CALL_REMINDER_HOURS : rule?.triggerOffset ?? LEAD_MEETING_REMINDER_HOURS;
  const sendAt = new Date(meetingAt.getTime() - offsetHours * 60 * 60 * 1000);
  if (sendAt <= new Date()) return null; // booked closer than the lead time → no reminder

  const existing = await prisma.scheduledMessage.findFirst({
    where: { relatedEntityType: LEAD_MEETING_ENTITY, relatedEntityId: meeting.id, status: "PENDING" },
  });
  if (existing) return null;

  if (salesCall) {
    const { salesCallReminderMessage, SALES_CALL_REMINDER_FLOW } = await import("@/lib/alldog/voice-agent/messages");
    const m = salesCallReminderMessage({ date: meeting.date, startTime: meeting.startTime, leadName: meeting.lead.name }, sendAt);
    return prisma.scheduledMessage.create({
      data: {
        businessId: meeting.businessId,
        customerId: null,
        channel: "whatsapp",
        templateKey: "sales_call_reminder_2h",
        payloadJson: JSON.stringify({ body: m.body, to, flow: SALES_CALL_REMINDER_FLOW, templateChain: m.templateChain, templateOnly: true }),
        sendAt,
        status: "PENDING",
        relatedEntityType: LEAD_MEETING_ENTITY,
        relatedEntityId: meeting.id,
      },
    });
  }

  const formattedDate = new Intl.DateTimeFormat("he-IL", {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone: "Asia/Jerusalem",
  }).format(meetingAt);
  const serviceName = meeting.service?.name?.trim() || DEFAULT_MEETING_LABEL;
  const contactPhone = (customerContactPhoneOf(rule?.business) ?? customerContactPhoneOf(bizSettings) ?? "").trim();

  let body: string;
  if (rule?.template?.body) {
    body = interpolateTemplate(rule.template.body, {
      customerName: meeting.lead.name,
      date: formattedDate,
      time: meeting.startTime,
      serviceName,
      location: meeting.location ?? "",
      businessPhone: contactPhone,
    });
  } else {
    const placePart = meeting.location?.trim() ? `\nמיקום: ${meeting.location.trim()}` : "";
    const footer = contactPhone
      ? `\n\n_הודעה אוטומטית – אין להשיב להודעה זו.\nלפניות ויצירת קשר ישיר עם בית העסק: ${contactPhone}_`
      : "";
    const typePart = meeting.service?.name?.trim() ? `\n${serviceName}` : "";
    body = `שלום ${meeting.lead.name}! ${petEmoji(await getBusinessVertical(meeting.businessId))}\n\nתזכורת לפגישה שלנו ב-${formattedDate} בשעה ${meeting.startTime}.${typePart}${placePart}\n\nנתראה! 😊${footer}`;
  }

  // The lead has usually not messaged in 24h — a template is required. The approved
  // appointment-reminder templates fit (name · date · time · service · phone).
  const templateChain = appointmentReminderChain({
    customerName: meeting.lead.name,
    date: formattedDate,
    time: meeting.startTime,
    serviceName,
    businessPhone: contactPhone,
  });

  return prisma.scheduledMessage.create({
    data: {
      businessId: meeting.businessId,
      customerId: null,
      channel: "whatsapp",
      templateKey: rule ? `automation-rule-${rule.id}` : "lead_meeting_reminder_24h",
      payloadJson: JSON.stringify({ body, to, flow: "lead_meeting_reminder", templateChain }),
      sendAt,
      status: "PENDING",
      relatedEntityType: LEAD_MEETING_ENTITY,
      relatedEntityId: meeting.id,
    },
  });
}

/** Cancel the pending reminder of a lead meeting (moved, canceled, closed, lead converted). */
export async function cancelLeadMeetingReminder(meetingId: string) {
  return prisma.scheduledMessage.updateMany({
    where: { relatedEntityType: LEAD_MEETING_ENTITY, relatedEntityId: meetingId, status: "PENDING" },
    data: { status: "CANCELED" },
  });
}

// ─── Boarding checkout reminder scheduling ────────────────────────────────────

interface BoardingStayForReminder {
  id: string;
  businessId: string;
  customerId: string | null;
  checkOut: Date | null;
  pet: { name: string };
  customer: { name: string };
}

/**
 * Schedule a WhatsApp reminder before boarding checkout.
 * Checks for an active boarding_pickup AutomationRule; falls back to hardcoded 24h/body.
 * Returns null if checkOut is null or send time is already in the past.
 */
export async function scheduleBoardingCheckoutReminder(stay: BoardingStayForReminder) {
  if (!stay.checkOut || !stay.customerId) return null;

  // Check business WhatsApp settings + tier
  const bizSettings = await prisma.business.findUnique({
    where: { id: stay.businessId },
    select: { whatsappRemindersEnabled: true, phone: true, customerContactPhone: true, tier: true, featureOverrides: true },
  });
  if (!bizSettings?.whatsappRemindersEnabled) return null;
  const overrides = (bizSettings.featureOverrides as Record<string, boolean> | null) ?? null;
  if (!hasFeatureWithOverrides(bizSettings.tier, "whatsapp_reminders", overrides)) return null;

  // Look up active boarding_pickup automation rule.
  // Require it: the pickup reminder sends only when this automation is turned on
  // (previously it fell back to sending even with the toggle off).
  const rule = await prisma.automationRule.findFirst({
    where: { businessId: stay.businessId, trigger: "boarding_pickup", isActive: true },
    include: {
      template: { select: { body: true } },
      business: { select: { phone: true, customerContactPhone: true } },
    },
  });
  if (!rule) return null;

  const offsetHours = rule?.triggerOffset ?? 24;
  const sendAt = new Date(stay.checkOut.getTime() - offsetHours * 60 * 60 * 1000);
  if (sendAt <= new Date()) return null;

  const formattedDate = new Intl.DateTimeFormat("he-IL", {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone: "Asia/Jerusalem",
  }).format(stay.checkOut);

  let body: string;
  if (rule?.template?.body) {
    body = interpolateTemplate(rule.template.body, {
      customerName: stay.customer.name,
      petName: stay.pet.name,
      date: formattedDate,
      businessPhone: customerContactPhoneOf(rule.business) ?? "",
    });
  } else {
    const bizPhone = customerContactPhoneOf(bizSettings) ?? "";
    const footer = `\n\n_הודעה אוטומטית – אין להשיב להודעה זו.\nלפניות ויצירת קשר ישיר עם בית העסק: ${bizPhone}_`;
    body = `שלום ${stay.customer.name}! 🏨\n\nתזכורת – מחר (${formattedDate}) הוא יום האיסוף של ${stay.pet.name} מהפנסיון.\n\n${stay.pet.name} נהנה/נהנתה מאוד ומחכה לכם! 🐕${footer}`;
  }

  // Ordered chain: _v2 (footer phone param) first, original 2-param template second.
  const contactPhone = (customerContactPhoneOf(rule?.business) ?? customerContactPhoneOf(bizSettings) ?? "").trim();
  const templateChain = boardingCheckoutChain({
    customerName: stay.customer.name,
    petName: stay.pet.name,
    businessPhone: contactPhone,
  });

  return prisma.scheduledMessage.create({
    data: {
      businessId: stay.businessId,
      customerId: stay.customerId,
      channel: "whatsapp",
      templateKey: rule ? `automation-rule-${rule.id}` : "boarding_checkout_reminder_24h",
      payloadJson: JSON.stringify({ body, flow: "boarding_checkout", templateChain }),
      sendAt,
      status: "PENDING",
      relatedEntityType: "BOARDING",
      relatedEntityId: stay.id,
    },
  });
}

/**
 * Cancel all pending checkout reminders for a boarding stay.
 */
export async function cancelBoardingCheckoutReminders(stayId: string) {
  return prisma.scheduledMessage.updateMany({
    where: {
      relatedEntityType: "BOARDING",
      relatedEntityId: stayId,
      status: "PENDING",
    },
    data: { status: "CANCELED" },
  });
}

/**
 * Cancel existing reminders and reschedule (call when checkOut date changes).
 */
export async function rescheduleBoardingCheckoutReminder(stay: BoardingStayForReminder) {
  await cancelBoardingCheckoutReminders(stay.id);
  return scheduleBoardingCheckoutReminder(stay);
}

/**
 * Schedule a "thank you for staying" WhatsApp message after checkout.
 * Sends 1 hour after checkout.
 * Idempotent — uses relatedEntityId for deduplication.
 */
export async function scheduleBoardingThankYou(stay: BoardingStayForReminder) {
  if (!stay.customerId) return null;

  // Enforce tier gate: thank-you messages require BASIC+ (same as reminders)
  const bizSettings = await prisma.business.findUnique({
    where: { id: stay.businessId },
    select: { tier: true, featureOverrides: true, whatsappRemindersEnabled: true, phone: true, customerContactPhone: true },
  });
  if (!bizSettings?.whatsappRemindersEnabled) return null;
  const overrides = (bizSettings?.featureOverrides as Record<string, boolean> | null) ?? null;
  if (!hasFeatureWithOverrides(bizSettings?.tier ?? "free", "whatsapp_reminders", overrides)) return null;

  // Require the per-message "boarding_thank_you" automation to be active — the
  // thank-you sends only when this automation is explicitly turned on.
  const rule = await prisma.automationRule.findFirst({
    where: { businessId: stay.businessId, trigger: "boarding_thank_you", isActive: true },
    select: { id: true },
  });
  if (!rule) return null;

  const relatedEntityId = `boarding-thankyou-${stay.id}`;

  const existing = await prisma.scheduledMessage.findFirst({
    where: {
      relatedEntityType: "BOARDING_THANKYOU",
      relatedEntityId,
      status: { in: ["PENDING", "SENT"] },
    },
  });
  if (existing) return null;

  const sendAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour from now
  const body = `שלום ${stay.customer.name}! 🐾 תודה ש-${stay.pet.name} שהה/שהתה אצלנו. היה לנו כיף ואנחנו מקווים שגם ${stay.pet.name} נהנה/נהנתה! נשמח לארח אתכם שוב 💛`;

  // Ordered chain: UTILITY stay_summary first, then the MARKETING _v2 and original.
  const contactPhone = (customerContactPhoneOf(bizSettings) ?? "").trim();
  const templateChain = boardingThankYouChain({
    customerName: stay.customer.name,
    petName: stay.pet.name,
    businessPhone: contactPhone,
  });

  return prisma.scheduledMessage.create({
    data: {
      businessId: stay.businessId,
      customerId: stay.customerId,
      channel: "whatsapp",
      templateKey: "boarding_thank_you",
      payloadJson: JSON.stringify({ body, flow: "boarding_thank_you", templateChain }),
      sendAt,
      status: "PENDING",
      relatedEntityType: "BOARDING_THANKYOU",
      relatedEntityId,
    },
  });
}

// ─── Reminder scheduling service for training group sessions ───

/**
 * Schedule reminders for all active participants of a given session.
 * Creates PENDING scheduled messages at (session_datetime - lead_hours)
 * and optionally at same-day morning.
 */
export async function scheduleGroupSessionReminders(sessionId: string) {
  const session = await prisma.trainingGroupSession.findUnique({
    where: { id: sessionId },
    include: {
      trainingGroup: {
        include: {
          participants: {
            where: { status: "ACTIVE" },
            include: {
              customer: true,
              dog: true,
            },
          },
        },
      },
    },
  });

  if (!session || session.status === "CANCELED") return [];

  const group = session.trainingGroup;
  if (!group.reminderEnabled) return [];

  const createdMessages: string[] = [];

  for (const participant of group.participants) {
    const messages = buildReminderMessages(
      group,
      session,
      participant.customer,
      participant.dog,
      participant.id
    );

    for (const msg of messages) {
      // Only schedule if sendAt is in the future
      if (msg.sendAt > new Date()) {
        const existing = await prisma.scheduledMessage.findFirst({
          where: {
            relatedEntityType: msg.relatedEntityType,
            relatedEntityId: msg.relatedEntityId,
            templateKey: msg.templateKey,
            customerId: msg.customerId,
            status: { in: ["PENDING", "SENT"] },
          },
        });
        if (existing) continue;
        const created = await prisma.scheduledMessage.create({ data: msg });
        createdMessages.push(created.id);
      }
    }
  }

  // Emit analytics event
  if (createdMessages.length > 0) {
    await prisma.analyticsEvent.create({
      data: {
        businessId: group.businessId,
        type: "group_session_reminder_scheduled",
        entityType: "training_group_session",
        entityId: sessionId,
        metadataJson: JSON.stringify({ count: createdMessages.length }),
      },
    });
  }

  return createdMessages;
}

/**
 * Cancel all pending reminders for a session and regenerate.
 * Used when session datetime changes.
 */
export async function rescheduleGroupSessionReminders(sessionId: string) {
  await cancelGroupSessionReminders(sessionId);
  return scheduleGroupSessionReminders(sessionId);
}

/**
 * Cancel all pending reminders for a session.
 */
export async function cancelGroupSessionReminders(sessionId: string) {
  const result = await prisma.scheduledMessage.updateMany({
    where: {
      relatedEntityType: "GROUP_SESSION",
      relatedEntityId: sessionId,
      status: "PENDING",
    },
    data: { status: "CANCELED" },
  });
  return result.count;
}

/**
 * Schedule reminders for a new participant added to a group.
 * Only creates reminders for future sessions.
 */
export async function scheduleRemindersForNewParticipant(
  groupId: string,
  participantId: string
) {
  const participant = await prisma.trainingGroupParticipant.findUnique({
    where: { id: participantId },
    include: { customer: true, dog: true },
  });

  if (!participant || participant.status !== "ACTIVE") return [];
  // Defense in depth: the participant must actually belong to the given group —
  // otherwise reminders get written under another group's (possibly another
  // business's) businessId. Callers must not pass an unvalidated URL segment.
  if (participant.trainingGroupId !== groupId) return [];

  const group = await prisma.trainingGroup.findUnique({
    where: { id: groupId },
    include: {
      sessions: {
        where: {
          status: "SCHEDULED",
          sessionDatetime: { gt: new Date() },
        },
      },
    },
  });

  if (!group || !group.reminderEnabled) return [];

  const createdMessages: string[] = [];

  for (const session of group.sessions) {
    const messages = buildReminderMessages(
      group,
      session,
      participant.customer,
      participant.dog,
      participant.id
    );

    for (const msg of messages) {
      if (msg.sendAt > new Date()) {
        const created = await prisma.scheduledMessage.create({ data: msg });
        createdMessages.push(created.id);
      }
    }
  }

  return createdMessages;
}

// ─── Internal helpers ───

interface GroupLike {
  id: string;
  name: string;
  location: string | null;
  reminderLeadHours: number;
  reminderSameDay: boolean;
  businessId: string;
}

interface SessionLike {
  id: string;
  sessionDatetime: Date;
}

interface CustomerLike {
  id: string;
  name: string;
}

interface DogLike {
  id: string;
  name: string;
}

function buildReminderMessages(
  group: GroupLike,
  session: SessionLike,
  customer: CustomerLike,
  dog: DogLike,
  _participantId: string // eslint-disable-line @typescript-eslint/no-unused-vars
) {
  const messages: Array<{
    businessId: string;
    customerId: string;
    channel: string;
    templateKey: string;
    payloadJson: string;
    sendAt: Date;
    status: string;
    relatedEntityType: string;
    relatedEntityId: string;
  }> = [];

  const sessionDate = new Date(session.sessionDatetime);
  const formattedDatetime = new Intl.DateTimeFormat("he-IL", {
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Asia/Jerusalem",
  }).format(sessionDate);

  const formattedTime = new Intl.DateTimeFormat("he-IL", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Asia/Jerusalem",
  }).format(sessionDate);

  const payload = {
    customer_name: customer.name,
    dog_name: dog.name,
    group_name: group.name,
    session_datetime: formattedDatetime,
    session_time: formattedTime,
    location: group.location || "המיקום שנקבע",
  };

  // Lead-hours reminder (e.g. 48h before)
  const leadMs = group.reminderLeadHours * 60 * 60 * 1000;
  const leadSendAt = new Date(sessionDate.getTime() - leadMs);

  messages.push({
    businessId: group.businessId,
    customerId: customer.id,
    channel: "whatsapp",
    templateKey: REMINDER_TEMPLATES.GROUP_SESSION_REMINDER_48H.key,
    payloadJson: JSON.stringify(payload),
    sendAt: leadSendAt,
    status: "PENDING",
    relatedEntityType: "GROUP_SESSION",
    relatedEntityId: session.id,
  });

  // Same-day morning reminder (08:00 on session day, in UTC — adjust to local tz as needed)
  if (group.reminderSameDay) {
    const sameDaySendAt = new Date(sessionDate);
    sameDaySendAt.setUTCHours(6, 0, 0, 0); // 06:00 UTC = 08:00 Israel standard time

    // Only if the same-day reminder is different from the lead-hours one
    if (sameDaySendAt.getTime() !== leadSendAt.getTime()) {
      messages.push({
        businessId: group.businessId,
        customerId: customer.id,
        channel: "whatsapp",
        templateKey: REMINDER_TEMPLATES.GROUP_SESSION_REMINDER_SAME_DAY.key,
        payloadJson: JSON.stringify(payload),
        sendAt: sameDaySendAt,
        status: "PENDING",
        relatedEntityType: "GROUP_SESSION",
        relatedEntityId: session.id,
      });
    }
  }

  return messages;
}

// ─── Service Dog Meeting reminder scheduling ──────────────────────────────────

const MEETING_TYPE_LABELS: Record<string, string> = {
  ASSESSMENT: "הערכה ראשונית",
  INITIAL_TRAINING: "הדרכה ראשונית",
  RECIPIENT_TRAINING: "אימון עם כלב השירות",
  COMPATIBILITY_CHECK: "בדיקת התאמה",
  FOLLOW_UP: "מעקב",
  ANNUAL_REVIEW: "בדיקה שנתית",
  OTHER: "פגישה",
};

interface ServiceDogMeetingForReminder {
  meetingId: string;           // synthetic ID — use recipientId + meeting.date
  recipientId: string;
  businessId: string;
  recipientName: string;
  recipientPhone: string | null;
  meetingDate: Date;
  meetingType: string;
  trainerName: string;
}

/**
 * Schedule a WhatsApp reminder 24h before a joint training session with the service dog recipient.
 * Idempotent — skips if a PENDING reminder already exists (keyed by recipientId+date).
 * The WhatsApp message will fire as soon as Meta Business Verification is approved.
 */
export async function scheduleServiceDogMeetingReminder(meeting: ServiceDogMeetingForReminder) {
  if (!meeting.recipientPhone) return null; // no phone → skip

  const sendAt = new Date(meeting.meetingDate.getTime() - 24 * 60 * 60 * 1000);
  if (sendAt <= new Date()) return null;

  // Look up active automation rule for this trigger
  const rule = await prisma.automationRule.findFirst({
    where: { businessId: meeting.businessId, trigger: "service_dog_meeting_reminder", isActive: true },
    include: {
      template: { select: { body: true } },
      business: { select: { phone: true, customerContactPhone: true } },
    },
  });

  // Deduplicate by relatedEntityId (recipientId + ISO date)
  const entityId = `${meeting.recipientId}__${meeting.meetingDate.toISOString()}`;
  const existing = await prisma.scheduledMessage.findFirst({
    where: { relatedEntityType: "SERVICE_DOG_MEETING", relatedEntityId: entityId, status: "PENDING" },
  });
  if (existing) return null;

  const formattedDate = new Intl.DateTimeFormat("he-IL", {
    weekday: "long", day: "numeric", month: "long", timeZone: "Asia/Jerusalem",
  }).format(meeting.meetingDate);
  const formattedTime = meeting.meetingDate.toLocaleTimeString("he-IL", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Jerusalem" });
  const typeLabel = MEETING_TYPE_LABELS[meeting.meetingType] ?? MEETING_TYPE_LABELS.OTHER;

  let body: string;
  if (rule?.template?.body) {
    body = interpolateTemplate(rule.template.body, {
      customerName: meeting.recipientName,
      date: formattedDate,
      time: formattedTime,
      serviceName: typeLabel,
      businessPhone: customerContactPhoneOf(rule.business) ?? "",
    });
  } else {
    body = `שלום ${meeting.recipientName}! 🐾 תזכורת: מחר (${formattedDate}) בשעה ${formattedTime} יש לנו ${typeLabel} עם כלב השירות. מאמן: ${meeting.trainerName}. נתראה!`;
  }

  return prisma.scheduledMessage.create({
    data: {
      businessId: meeting.businessId,
      customerId: null,
      channel: "whatsapp",
      templateKey: rule ? `automation-rule-${rule.id}` : "service_dog_meeting_reminder_24h",
      payloadJson: JSON.stringify({ body, to: meeting.recipientPhone }),
      sendAt,
      status: "PENDING",
      relatedEntityType: "SERVICE_DOG_MEETING",
      relatedEntityId: entityId,
    },
  });
}

// ─── Training session reminder scheduling ─────────────────────────────────────

interface TrainingSessionForReminder {
  sessionId: string;
  sessionDate: Date;
  businessId: string;
  customerId: string | null;
  customerName: string;
  customerPhone: string;
  dogName: string;
  programName: string;
}

/**
 * Schedule a WhatsApp reminder before a future training session.
 * Only fires when the session date is in the future.
 * Idempotent — skips if a PENDING reminder already exists for this session.
 */
export async function scheduleTrainingSessionReminder(data: TrainingSessionForReminder) {
  if (!data.customerId) return null;
  if (data.sessionDate <= new Date()) return null; // past/today — no reminder needed
  // Meeting booked as a calendar appointment → the appointment reminder covers it (rule #45).
  const linked = await prisma.trainingProgramSession.findUnique({
    where: { id: data.sessionId },
    select: { appointmentId: true },
  });
  if (linked?.appointmentId) return null;

  const bizSettings = await prisma.business.findUnique({
    where: { id: data.businessId },
    select: { whatsappRemindersEnabled: true, whatsappReminderLeadHours: true, phone: true, customerContactPhone: true, tier: true, featureOverrides: true },
  });
  if (!bizSettings?.whatsappRemindersEnabled) return null;
  const overrides = (bizSettings.featureOverrides as Record<string, boolean> | null) ?? null;
  if (!hasFeatureWithOverrides(bizSettings.tier, "whatsapp_reminders", overrides)) return null;

  const offsetHours = bizSettings.whatsappReminderLeadHours ?? 48;
  const sendAt = new Date(data.sessionDate.getTime() - offsetHours * 60 * 60 * 1000);
  if (sendAt <= new Date()) return null;

  // Deduplicate
  const existing = await prisma.scheduledMessage.findFirst({
    where: { relatedEntityType: "TRAINING_SESSION", relatedEntityId: data.sessionId, status: "PENDING" },
  });
  if (existing) return null;

  const formattedDate = new Intl.DateTimeFormat("he-IL", {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone: "Asia/Jerusalem",
  }).format(data.sessionDate);

  const hasExplicitTime = !(data.sessionDate.getUTCHours() === 0 && data.sessionDate.getUTCMinutes() === 0);
  const formattedTime = hasExplicitTime
    ? new Intl.DateTimeFormat("he-IL", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Jerusalem" }).format(data.sessionDate)
    : null;

  const bizPhone = (customerContactPhoneOf(bizSettings) ?? "").trim();
  const footer = `\n\n_הודעה אוטומטית – אין להשיב להודעה זו.\nלפניות ויצירת קשר ישיר עם בית העסק: ${bizPhone}_`;
  const timeStr = formattedTime ? ` בשעה ${formattedTime}` : "";
  // Verticals: a program without a subject ("generic") — no dog words; dogName = the program name there.
  const vertical = await getBusinessVertical(data.businessId);
  const body = vertical === "generic"
    ? `שלום ${data.customerName}!\n\nתזכורת למפגש ${data.programName} ב-${formattedDate}${timeStr}.\n\nנתראה! 😊${footer}`
    : `שלום ${data.customerName}! 🐾\n\nתזכורת למפגש אילוף עם ${data.dogName} ב-${formattedDate}${timeStr}.\n\nנתראה! 😊${footer}`;

  // Reuses the appointment reminder templates. A date-only session has no time →
  // every template step has an empty {{3}} and is dropped → free text only (Meta
  // would have rejected the empty param anyway).
  const templateChain = trainingSessionReminderChain({
    customerName: data.customerName,
    date: formattedDate,
    time: formattedTime ?? "",
    dogName: data.dogName,
    businessPhone: bizPhone,
  });

  return prisma.scheduledMessage.create({
    data: {
      businessId: data.businessId,
      customerId: data.customerId,
      channel: "whatsapp",
      templateKey: "training_session_reminder",
      payloadJson: JSON.stringify({ body, flow: "training_session_reminder", templateChain }),
      sendAt,
      status: "PENDING",
      relatedEntityType: "TRAINING_SESSION",
      relatedEntityId: data.sessionId,
    },
  });
}

/**
 * Cancel pending training session reminder (e.g. if session is deleted or rescheduled).
 */
export async function cancelTrainingSessionReminder(sessionId: string) {
  return prisma.scheduledMessage.updateMany({
    where: { relatedEntityType: "TRAINING_SESSION", relatedEntityId: sessionId, status: "PENDING" },
    data: { status: "CANCELED" },
  });
}
