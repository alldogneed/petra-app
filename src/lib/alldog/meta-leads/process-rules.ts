/**
 * AllDog — Meta Lead Ads: what happens to one stored intake row (pure rules, unit-tested, no DB).
 *
 *   LeadIntake "received" → Petra lead (source "מטה · טופס") or a journal line on the active lead
 *   → optional first WhatsApp from the AllDog bot number (meta_lead_first_contact → _basic).
 *
 * Or's decisions (4.12.2026):
 * - ALLDOG_META_LEADS_ENABLED=true  → rows are processed (lead created / merged).
 *   ALLDOG_META_LEADS_WA_ENABLED=true → the first WhatsApp is sent too (separate, for the 1-day pilot).
 * - Rows already "skipped" are never processed later.
 * - No checked consent → no message; lead + task for Racheli. Any checkbox key counts.
 * - Late = more than 30 min from Meta's created_time to the moment of PROCESSING; unknown time = late.
 *   Late → no message; task for Racheli marked "נקלט באיחור".
 * - Test rows (Meta dummy data or a phone in ALLDOG_META_TEST_PHONES): lead name starts with
 *   "(בדיקה)" (round brackets — sanitizeName strips [] {} <>), source "מטה · טופס · בדיקה", no tasks for Racheli. WhatsApp only to a listed test phone
 *   that is a valid Israeli mobile.
 * - Merge into an ACTIVE lead: journal line, empty fields filled, no task. The first message is sent
 *   only when there is no live bot conversation / rep handling and none of the 3 form-lead conditions
 *   holds (answered call / missed-call message in 24h / form message in 24h) — checked at send time.
 * - trafficSource "paid" only when Meta says the lead is not organic.
 * - {{2}}: only 4 answers read naturally; the rest (and "אחר" / missing / unknown) → basic template.
 *   The bot always gets the form's answers as context.
 * - Failed processing is retried up to 3 times, then Or is alerted and Racheli gets a task.
 * Or (5.12.2026):
 * - A phone that is not a valid Israeli number → lead WITHOUT a phone (never matched / merged by
 *   phone), the number as typed in the journal + task, no message.
 * - Name: sanitized before the length check (nothing usable → "ליד ממטה").
 * - {{1}}: first real word of the name (titles / emoji / brackets dropped); under 2 / over 15
 *   letters or any digit → basic template. In doubt: no name rather than a wrong one.
 */
import { readEnv } from "@/lib/read-env";
import { sanitizeName } from "@/lib/validation";
import { renderTemplateBody, type TemplateStep } from "@/lib/alldog/missed-call-rules";
import { isLateCapture, isTestPhone, LATE_CAPTURE_MS, readable } from "@/lib/alldog/meta-leads/fields";
import type { LeadAttribution } from "@/lib/lead-attribution";

export const META_LEAD_SOURCE = "מטה · טופס";
export const META_TEST_LEAD_SOURCE = "מטה · טופס · בדיקה";
export const META_TEST_NAME_PREFIX = "(בדיקה)";
export const META_JOURNAL_PREFIX = "[מטה · טופס]";
export const META_PLACEHOLDER_NAME = "ליד ממטה";
export const META_LATE_LABEL = "נקלט באיחור";

export const META_PROCESS_MAX_ATTEMPTS = 3;
/** A row stuck in "processing" this long (crashed run) may be claimed again. */
export const META_STALE_PROCESSING_MS = 10 * 60 * 1000;
export const META_PROCESSING_STATUS = "processing";

/**
 * A phone listed in ALLDOG_META_TEST_PHONES (comma / space separated, any Israeli format).
 * Or (5.12.2026): such a phone is exempt from quiet hours / Shabbat — the Meta first message,
 * the 4–6 min reminder and the partial closing go out at any time, so a full test conversation can
 * run on a Saturday. Every other phone keeps quiet hours exactly as before.
 */
export function isMetaTestPhone(phone: string | null | undefined): boolean {
  return isTestPhone(phone, readEnv("ALLDOG_META_TEST_PHONES"));
}

export function isMetaLeadsWaEnabled(): boolean {
  return readEnv("ALLDOG_META_LEADS_WA_ENABLED")?.toLowerCase() === "true";
}

/** Approved Meta templates (Utility, he, WABA 2072742693367429) — bodies word for word for the rep chat. */
export const META_FIRST_TEMPLATES = {
  full: {
    name: "meta_lead_first_contact",
    body: "היי {{1}} , כאן AllDog 🙂 קיבלנו את הפרטים שהשארתם בטופס לגבי {{2}}. כדי להתאים לכם את השיחה עם הצוות , בן כמה הכלב ואיזה גזע ?",
  },
  basic: {
    name: "meta_lead_first_contact_basic",
    body: "היי , כאן AllDog 🙂 קיבלנו את הפרטים שהשארתם בטופס. כדי להתאים לכם את השיחה עם הצוות , בן כמה הכלב ואיזה גזע ?",
  },
} as const;
export const META_FIRST_LANGUAGE = "he";

/** The readable form answer → the words after "לגבי" in the full template. Anything else → basic. */
const PROBLEM_TEMPLATE_TEXT: Record<string, string> = {
  "משיכה ברצועה": "המשיכה ברצועה",
  נביחות: "הנביחות",
  "קושי להישאר לבד": "הקושי של הכלב להישאר לבד",
  "גור חדש": "הגור החדש",
};

export function problemTemplateText(problem: string | null | undefined): string | null {
  const p = readable(problem);
  return p ? PROBLEM_TEMPLATE_TEXT[p] ?? null : null;
}

function step(t: { name: string; body: string }, params: string[]): TemplateStep {
  return { name: t.name, params, text: renderTemplateBody(t.body, params) };
}

/** Full template only with a first name AND a natural {{2}}; the basic one is always the last step. */
export function metaFirstSteps(firstName: string | null, problem: string | null | undefined): TemplateStep[] {
  const basic = step(META_FIRST_TEMPLATES.basic, []);
  const text = problemTemplateText(problem);
  if (!firstName || !text) return [basic];
  return [step(META_FIRST_TEMPLATES.full, [firstName, text]), basic];
}

/** The template that comes after `name` in the chain (delivery-status fallback), or null. */
/** Hebrew reason for the journal when the first message was skipped at queue / send time. */
export const META_SKIP_LABELS: Record<string, string> = {
  disabled: "שליחת וואטסאפ ללידים ממטה כבויה",
  conversation_gone: "שיחת הבוט נמחקה",
  lead_gone: "הליד נמחק",
  lead_closed: "הליד כבר נסגר",
  answered_call: "כבר הייתה שיחת טלפון שנענתה",
  active_conversation: "יש שיחת בוט פעילה או שנציגה מטפלת",
  stopped: "הלקוח ביקש להפסיק הודעות מהבוט",
  customer_wrote: "הלקוח כבר כתב לבוט בעצמו",
  missed_call_sent: "נשלחה הודעת שיחה שלא נענתה ב-24 השעות האחרונות",
  sent_recently: "כבר נשלחה הודעה אוטומטית למספר ב-24 השעות האחרונות",
  already_scheduled: "ההודעה כבר בתור",
};

export function metaSkipJournal(reason: string): string {
  return `[מטה · טופס] לא נשלחה הודעת וואטסאפ אוטומטית: ${META_SKIP_LABELS[reason] ?? reason}`;
}

export function nextTemplateAfter(name: string): TemplateStep | null {
  return name === META_FIRST_TEMPLATES.full.name ? step(META_FIRST_TEMPLATES.basic, []) : null;
}

export type MetaNoWaReason =
  | "wa_disabled"
  | "test_not_listed"
  | "bad_phone"
  | "no_mobile"
  | "no_consent"
  | "late"
  | "existing_customer";

export const META_NO_WA_LABELS: Record<MetaNoWaReason, string> = {
  wa_disabled: "שליחת וואטסאפ ללידים ממטה כבויה",
  test_not_listed: "ליד בדיקה בלי טלפון מרשימת הבדיקה",
  bad_phone: "טלפון לא תקין או לא ישראלי",
  no_mobile: "אין וואטסאפ (לא נייד ישראלי)",
  no_consent: "לא סומנה הסכמה בטופס",
  late: META_LATE_LABEL,
  existing_customer: "לקוח קיים",
};

export interface MetaDecisionInput {
  isTest: boolean;
  testPhone: boolean;
  mobile: string | null;
  /** A phone was typed but it is not a valid Israeli number → the lead is created without it. */
  badPhone?: boolean;
  consentGiven: boolean | null;
  sourceCreatedAt: Date | null;
  processedAt: Date;
  existingCustomerId: string | null;
  hasActiveLead: boolean;
  waEnabled: boolean;
  /** A rep took the bot conversation of this phone (WaBotConversation.status "handoff"). */
  repHandling?: boolean;
}

const MERGE_TASK_REASONS: MetaNoWaReason[] = ["late", "no_consent", "no_mobile"];

export interface MetaDecision {
  action: "create" | "merge";
  test: boolean;
  late: boolean;
  /** null → the first message is scheduled (send-time checks still apply). */
  noWaReason: MetaNoWaReason | null;
  /** A task for Racheli (never for test leads; on a merge only when re-filled without a message). */
  task: { title: string; priority: "HIGH" | "URGENT" } | null;
}

export function decideMetaLead(i: MetaDecisionInput, lateMs: number = LATE_CAPTURE_MS): MetaDecision {
  const test = i.isTest || i.testPhone;
  const late = isLateCapture(i.sourceCreatedAt, i.processedAt, lateMs);
  const action: MetaDecision["action"] = i.hasActiveLead ? "merge" : "create";
  // An existing customer never gets the bot — new lead or merged (Or: customer rule before merge).
  const existingCustomer = !!i.existingCustomerId;

  let noWaReason: MetaNoWaReason | null = null;
  if (test && !i.testPhone) noWaReason = "test_not_listed";
  else if (i.badPhone) noWaReason = "bad_phone";
  else if (!i.mobile) noWaReason = "no_mobile";
  else if (i.consentGiven !== true) noWaReason = "no_consent";
  else if (late) noWaReason = "late";
  else if (existingCustomer) noWaReason = "existing_customer";
  else if (!i.waEnabled) noWaReason = "wa_disabled";

  let task: MetaDecision["task"] = null;
  if (!test && action === "create" && noWaReason) {
    const why = META_NO_WA_LABELS[noWaReason];
    task = {
      title:
        noWaReason === "late"
          ? `ליד ממטה · ${META_LATE_LABEL} — לחזור טלפונית`
          : noWaReason === "bad_phone"
            ? "ליד ממטה — טלפון לא תקין או לא ישראלי, לחזור ידנית"
            : `ליד ממטה — לחזור טלפונית (${why})`,
      priority: noWaReason === "late" || noWaReason === "wa_disabled" ? "URGENT" : "HIGH",
    };
  } else if (!test && action === "merge" && noWaReason && MERGE_TASK_REASONS.includes(noWaReason) && !i.repHandling) {
    // Or (4.12): the customer filled the form again on an active lead and got no message → a task,
    // unless a rep already took the conversation.
    task = { title: `מילא שוב טופס במטה — לא נשלחה הודעה (${META_NO_WA_LABELS[noWaReason]})`, priority: "HIGH" };
  }
  return { action, test, late, noWaReason, task };
}

/** "paid" only when Meta says not organic; organic → "social"; unknown → "unknown". */
export function metaAttribution(isOrganic: boolean | null | undefined, campaignId: string | null | undefined): LeadAttribution {
  const trafficSource = isOrganic === false ? "paid" : isOrganic === true ? "social" : "unknown";
  return {
    trafficSource,
    medium: "facebook_lead_form",
    campaign: isOrganic === false && campaignId ? campaignId : null,
    landingPage: null,
    referrer: null,
    firstPage: null,
    gclid: null,
    pageType: null,
  };
}

export function metaLeadName(fullName: string | null, test: boolean): string {
  // Same cleaning as createLead (it would reject a name that is only brackets / tags).
  const clean = sanitizeName(fullName ?? "").replace(/\s+/g, " ").trim();
  const base = clean.length >= 2 ? clean.slice(0, 90) : META_PLACEHOLDER_NAME;
  return test ? `${META_TEST_NAME_PREFIX} ${base}` : base;
}

/** Titles that are not a first name ("ד\"ר יעל" → "יעל"). Compared after ״/׳ → "/'. */
const NAME_TITLES = new Set([
  'ד"ר', "דר", "דר'", "דוקטור", "פרופ'", "פרופ", "פרופסור", 'עו"ד', "עוה\"ד", 'רו"ח', "הרב", "רב", "הרבנית", "ר'",
  "מר", "גב'", "גב", "גברת", "dr", "dr.", "mr", "mr.", "mrs", "mrs.", "ms", "ms.", "prof", "prof.",
]);
const NAME_PLACEHOLDER_WORDS = /^(ליד|לקוח|לקוחה|ללא|אין)$/;

/**
 * {{1}} of the full template — the first real word of the name, or null (→ basic template).
 * Or (5.12): titles, emoji and brackets are dropped; under 2 / over 15 characters or any digit → null.
 */
export function metaFirstName(fullName: string | null | undefined): string | null {
  const words = (fullName ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/[״]/g, '"')
    .replace(/[׳]/g, "'")
    .split(/\s+/)
    .filter(Boolean);
  for (const raw of words) {
    if (NAME_TITLES.has(raw.toLowerCase())) continue;
    // Keep letters, combining marks and inner ' " - only; edges are trimmed to letters.
    const word = raw.replace(/[^\p{L}\p{M}\d'"-]/gu, "").replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "");
    if (/\d/.test(raw)) return null; // digits anywhere in the first word: in doubt, no name
    if (!word) continue; // emoji / punctuation only
    if (NAME_TITLES.has(word.toLowerCase())) continue;
    if (word.length < 2 || word.length > 15 || NAME_PLACEHOLDER_WORDS.test(word)) return null;
    return word;
  }
  return null;
}

export interface MetaFormFacts {
  area: string | null;
  problem: string | null;
  startTimeframe: string | null;
}

/** Marker of one intake row in the journal / task — makes them idempotent across retries. */
export function metaIntakeRef(externalId: string): string {
  return `מזהה ליד במטה: ${externalId}`;
}

/** The journal line on the lead (new or merged). */
export function metaJournalText(f: MetaFormFacts, opts: { at: Date; late: boolean; noWaReason: MetaNoWaReason | null; test: boolean; ref?: string; rawPhone?: string | null }): string {
  const d = opts.at.toLocaleString("he-IL", { timeZone: "Asia/Jerusalem", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  const facts = [
    f.area ? `אזור: ${f.area}` : null,
    f.problem ? `מה מפריע: ${f.problem}` : null,
    f.startTimeframe ? `מתי להתחיל: ${f.startTimeframe}` : null,
  ].filter(Boolean);
  return [
    `${META_JOURNAL_PREFIX} השאיר פרטים בטופס של מודעת מטה (${d})${opts.test ? " · ליד בדיקה" : ""}`,
    facts.length ? facts.join(" · ") : null,
    f.area === "אזור אחר" ? "לבדיקת אזור" : null,
    opts.late ? META_LATE_LABEL : null,
    opts.noWaReason === "bad_phone" && opts.rawPhone ? `טלפון כפי שהוקלד בטופס: ${opts.rawPhone}` : null,
    opts.noWaReason && opts.noWaReason !== "late" ? `לא נשלח וואטסאפ אוטומטי: ${META_NO_WA_LABELS[opts.noWaReason]}` : null,
    opts.ref ?? null,
  ].filter(Boolean).join("\n");
}

/** The bot's context when the customer answers the Meta first message (whichever template went out). */
export function metaLeadContextNote(known: MetaFormFacts & { name?: string | null }): string {
  const facts = [
    known.name ? `שם: ${known.name}` : null,
    known.area ? `אזור: ${known.area}` : null,
    known.problem ? `מה הכי מפריע לו עם הכלב: ${known.problem}` : null,
    known.startTimeframe ? `מתי רוצה להתחיל: ${known.startTimeframe}` : null,
  ].filter(Boolean);
  return [
    "הלקוח השאיר פרטים בטופס של מודעה בפייסבוק/אינסטגרם וקיבל מאיתנו הודעת וואטסאפ אוטומטית ששאלה בן כמה הכלב ואיזה גזע, ועכשיו הוא עונה לה.",
    facts.length ? `ידוע מהטופס: ${facts.join(" · ")}. אל תשאל על אלה שוב.` : null,
    known.area === "אזור אחר" ? "האזור שסימן הוא \"אזור אחר\": שאל באיזו עיר הוא גר." : null,
    "בלי הודעת פתיחה. מגיבים למה שכתב וממשיכים משם.",
  ].filter(Boolean).join(" ");
}

/** Row may be (re)claimed: received, failed under the cap, or stuck in processing. */
export function isClaimable(row: { status: string; attempts: number; updatedAt: Date }, now: Date): boolean {
  if (row.status === "received") return true;
  if (row.status === "failed") return row.attempts < META_PROCESS_MAX_ATTEMPTS;
  if (row.status === META_PROCESSING_STATUS) return now.getTime() - row.updatedAt.getTime() > META_STALE_PROCESSING_MS && row.attempts < META_PROCESS_MAX_ATTEMPTS;
  return false;
}
