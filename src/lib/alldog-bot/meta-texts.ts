/**
 * AllDog — the ONLY customer-facing texts of a Meta Lead Ads conversation under
 * ALLDOG_META_BOT_RULES_ENABLED (Or, approved 5.12.2026). Verbatim, including the space before the
 * comma (as in the Meta templates). Change wording here only; the logic never builds these.
 * "בהקדם" becomes "אחרי השבת" / "אחרי החג" on Shabbat / a holiday (metaText(…, when)).
 */
export const META_TEXTS = {
  /** 1 — the bot finished collecting (transition + closing, one message). */
  closing: "מעולה , רשמנו הכל 🙂 נציגה מהצוות תחזור אליכם טלפונית בהקדם ותסביר על התהליך.",
  /** 2 — the 12-message cap. */
  cap: "רשמנו את כל מה שכתבתם 🙂 מכאן נציגה מהצוות ממשיכה איתכם , ותחזור אליכם טלפונית בהקדם.",
  /** 3 — "אזור אחר", after the customer wrote a city. */
  otherArea: "רשמנו 🙂 נבדוק מי מהמאלפים שלנו זמין באזור שלכם ונחזור אליכם.",
  /** 4 — the customer asked for a person. */
  human: "בשמחה 🙂 העברנו לנציגה מהצוות , והיא תחזור אליכם טלפונית בהקדם.",
  /** 5 — a general / intensive price question. */
  price: "החל מ-5,500 ש״ח עם אחריות מקצועית. את המחיר המדויק קובעים אחרי שיחה קצרה עם הצוות.",
  /** 6 — a follow-up price question (→ handoff). */
  priceFollowUp: "על המחיר נציגה מהצוות תסביר לכם בטלפון. העברנו לה , והיא תחזור אליכם בהקדם.",
  /** 7 — the customer stopped answering (the partial closing). */
  busy: "נראה שאתם עסוקים כרגע 🙂 נציגה מהצוות תחזור אליכם טלפונית בהקדם.",
  /** 8 — after the handoff, outside Racheli's hours (once per conversation). */
  afterHours: "קיבלנו 🙂 הצוות יחזור אליכם ביום העסקים הבא.",
  /** 9 — stop confirmation. */
  stop: "סגרנו את הפנייה ולא נפנה אליכם יותר. אם תרצו עזרה בהמשך , אפשר לכתוב לנו כאן.",
  /** 10 — the bot itself failed. */
  failed: "קיבלנו את ההודעה 🙂 נציגה מהצוות תחזור אליכם בהקדם.",
} as const;

export type MetaTextKey = keyof typeof META_TEXTS;

/** The texts whose "בהקדם" follows Shabbat / a holiday (Or: 1, 2, 4, 6, 7, 10). */
const TIMED: ReadonlySet<MetaTextKey> = new Set(["closing", "cap", "human", "priceFollowUp", "busy", "failed"]);

export type MetaWhen = "soon" | "after_shabbat" | "after_holiday";

/** The fixed text, with "בהקדם" swapped on Shabbat / a holiday. Pure — tested. */
export function metaText(key: MetaTextKey, when: MetaWhen = "soon"): string {
  const t = META_TEXTS[key];
  if (when === "soon" || !TIMED.has(key)) return t;
  return t.replace("בהקדם", when === "after_holiday" ? "אחרי החג" : "אחרי השבת");
}

/** Every fixed text in every timing — the bot's output guards must leave these untouched. */
export function allMetaTexts(): string[] {
  const keys = Object.keys(META_TEXTS) as MetaTextKey[];
  return [...new Set(keys.flatMap((k) => (["soon", "after_shabbat", "after_holiday"] as MetaWhen[]).map((w) => metaText(k, w))))];
}
