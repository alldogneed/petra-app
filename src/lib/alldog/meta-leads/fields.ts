/**
 * AllDog — Meta Lead Ads form answers, pure rules (unit-tested, no DB, no network).
 *
 * Built on the REAL keys of form 1494054392686932 (read in stage A, 4.12.2026):
 *   באיזה_אזור_אתם_גרים?        השרון / גוש_דן / השפלה / השומרון / אזור_אחר
 *   מה_הכי_מפריע_לכם_עם_הכלב?    משיכה_ברצועה / נביחות / תוקפנות_כלפי_כלבים_או_אנשים /
 *                                קושי_להישאר_לבד / הרס_או_צרכים_בבית / גור_חדש / אחר
 *   מתי_תרצו_להתחיל?             בשבועיים_הקרובים / בחודש_הקרוב / רק_מתעניינים_כרגע
 *   שם_מלא, מספר_טלפון
 *   consent: custom_disclaimer_responses[].is_checked === "1"
 * Meta returns option keys with underscores ("גוש_דן") — readable() turns them into the
 * text a person reads ("גוש דן") before anything reaches a WhatsApp message or Racheli's card.
 *
 * Test leads (Meta's Testing Tool / POST /{form_id}/test_leads) carry values like
 * "<test lead: dummy data for שם_מלא>" — no is_test flag exists, so that pattern is the marker.
 * Phones listed in ALLDOG_META_TEST_PHONES are marked test too (but may still get WhatsApp later).
 */

export const META_FORM_KEYS = {
  area: "באיזה_אזור_אתם_גרים?",
  problem: "מה_הכי_מפריע_לכם_עם_הכלב?",
  startTimeframe: "מתי_תרצו_להתחיל?",
  fullName: "שם_מלא",
  phone: "מספר_טלפון",
} as const;

/** Option key → readable text, exactly as the form shows it. Unknown keys fall back to "_" → " ". */
const READABLE: Record<string, string> = {
  השרון: "השרון",
  גוש_דן: "גוש דן",
  השפלה: "השפלה",
  השומרון: "השומרון",
  אזור_אחר: "אזור אחר",
  משיכה_ברצועה: "משיכה ברצועה",
  נביחות: "נביחות",
  תוקפנות_כלפי_כלבים_או_אנשים: "תוקפנות כלפי כלבים או אנשים",
  קושי_להישאר_לבד: "קושי להישאר לבד",
  הרס_או_צרכים_בבית: "הרס או צרכים בבית",
  גור_חדש: "גור חדש",
  אחר: "אחר",
  בשבועיים_הקרובים: "בשבועיים הקרובים",
  בחודש_הקרוב: "בחודש הקרוב",
  רק_מתעניינים_כרגע: "רק מתעניינים כרגע",
};

/** "גוש_דן" → "גוש דן". Already-readable text is returned trimmed. */
export function readable(value: string | null | undefined): string | null {
  const v = (value ?? "").trim();
  if (!v) return null;
  return READABLE[v] ?? v.replace(/_+/g, " ").replace(/\s+/g, " ").trim();
}

/** "Out of area" — the bot asks for the exact city and Racheli decides ("לבדיקת אזור"). */
export function isOutOfArea(area: string | null | undefined): boolean {
  return readable(area) === "אזור אחר";
}

/** {{2}} of meta_lead_first_contact: the readable problem; "אחר" / missing → "הכלב" (Or, 4.12). */
export function problemForTemplate(problem: string | null | undefined): string {
  const p = readable(problem);
  return !p || p === "אחר" ? "הכלב" : p;
}

export interface MetaFieldDatum {
  name?: string;
  values?: unknown[];
}

export interface MetaDisclaimerResponse {
  checkbox_key?: string;
  is_checked?: string | boolean;
}

export interface ParsedMetaAnswers {
  area: string | null;
  problem: string | null;
  startTimeframe: string | null;
  fullName: string | null;
  phone: string | null;
  /** true only when every consent checkbox in the response is checked; null when none came back. */
  consentGiven: boolean | null;
}

const TEST_VALUE = /^<test lead: dummy data for [^>]*>$/i;

function firstValue(fieldData: MetaFieldDatum[], key: string): string | null {
  const f = fieldData.find((d) => d?.name === key);
  const v = Array.isArray(f?.values) ? f!.values[0] : undefined;
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

/** Meta's dummy test data — never a real person. */
export function isDummyTestLead(fieldData: MetaFieldDatum[] | null | undefined): boolean {
  if (!Array.isArray(fieldData)) return false;
  return fieldData.some((d) => Array.isArray(d?.values) && d.values.some((v) => typeof v === "string" && TEST_VALUE.test(v.trim())));
}

export function parseConsent(responses: MetaDisclaimerResponse[] | null | undefined): boolean | null {
  if (!Array.isArray(responses) || responses.length === 0) return null;
  return responses.every((r) => r?.is_checked === true || r?.is_checked === "1" || r?.is_checked === "true");
}

/** Readable answers. A dummy test value becomes null (it is not a name, a phone or an area). */
export function parseMetaAnswers(
  fieldData: MetaFieldDatum[] | null | undefined,
  disclaimer?: MetaDisclaimerResponse[] | null,
): ParsedMetaAnswers {
  const fd = Array.isArray(fieldData) ? fieldData : [];
  const get = (k: string) => {
    const v = firstValue(fd, k);
    return v && !TEST_VALUE.test(v) ? v : null;
  };
  return {
    area: readable(get(META_FORM_KEYS.area)),
    problem: readable(get(META_FORM_KEYS.problem)),
    startTimeframe: readable(get(META_FORM_KEYS.startTimeframe)),
    fullName: get(META_FORM_KEYS.fullName),
    phone: get(META_FORM_KEYS.phone),
    consentGiven: parseConsent(disclaimer),
  };
}

/** Digits in 972… form: "054-1234567", "+972541234567", "00972541234567" → "972541234567". */
export function phoneKey(phone: string | null | undefined): string | null {
  let d = (phone ?? "").replace(/\D/g, "");
  if (!d) return null;
  if (d.startsWith("00")) d = d.slice(2);
  if (d.startsWith("0")) d = "972" + d.slice(1);
  return d.length >= 11 ? d : null;
}

/** ALLDOG_META_TEST_PHONES — comma/space separated, any Israeli format. */
export function isTestPhone(phone: string | null | undefined, list: string | undefined): boolean {
  const k = phoneKey(phone);
  if (!k || !list) return false;
  return list.split(/[,\s]+/).map(phoneKey).some((t) => t === k);
}

/** Captured more than 30 min after Meta created the lead → no "קיבלנו את הפרטים" message, straight to Racheli. */
export const LATE_CAPTURE_MS = 30 * 60 * 1000;

/**
 * Measured at CAPTURE (Petra stored the row), not at send time — a lead at 23:00 captured within a
 * minute is on time and still gets its first message when quiet hours end (Or, 4.12).
 * Unknown Meta time → treated as late (no proactive message without knowing when they asked).
 */
export function isLateCapture(sourceCreatedAt: Date | null | undefined, capturedAt: Date, maxMs: number = LATE_CAPTURE_MS): boolean {
  if (!sourceCreatedAt || Number.isNaN(sourceCreatedAt.getTime())) return true;
  return capturedAt.getTime() - sourceCreatedAt.getTime() > maxMs;
}

/** "2026-12-04T13:30:47+0000" (Meta) → Date; invalid → null. */
export function parseMetaTime(v: unknown): Date | null {
  if (typeof v !== "string" || !v) return null;
  const d = new Date(v.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  return Number.isNaN(d.getTime()) ? null : d;
}
