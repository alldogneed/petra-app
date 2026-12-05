/**
 * The customer's phone answered our message with its own WhatsApp Business auto-reply (Or's phone,
 * 5.12.2026: "תודה שפנית ל־… הפנייה שלך נקלטה … אחזור אליכם בהקדם" → the bot read "בהקדם" as urgency
 * and opened a "דחוף" task). Such a message is stored as a system row, gets one journal line, and
 * counts as NO reply (no bot answer, no urgency, lastInboundAt untouched).
 *
 * Or's rule: timing alone never decides. Wording must match; a fast arrival only strengthens a
 * weaker wording match. A real customer who answers in 10 seconds is never flagged.
 */
import { readEnv } from "@/lib/read-env";

export const CUSTOMER_AUTO_REPLY_KIND = "customer_auto_reply";

/** Any one of these alone = an auto-reply. */
const STRONG: RegExp[] = [
  /(?:הודעה|מענה|תגובה|תשובה)\s+אוטומטית?/u,
  /תודה\s+(?:על\s+)?(?:ש(?:פנית|פניתם|פנית)|פנייתך|פנייתכם|הפנייה)(?=\s|$|[.,!])/u,
  /(?:הפנייה|הפניה)\s+(?:שלך|שלכם)\s+(?:נקלטה|התקבלה|נרשמה)/u,
  /פנייתך\s+(?:נקלטה|התקבלה|נרשמה)/u,
  /הגעת(?:ם)?\s+ל[־-]?\S[\s\S]{0,120}שעות\s+(?:ה)?פעילות/u,
  /שעות\s+(?:ה)?פעילות\s*:/u,
  /\b(?:automated|automatic)\s+(?:message|reply|response)\b/i,
  /\bauto[-\s]?reply\b/i,
  /\bout\s+of\s+(?:the\s+)?office\b/i,
  /\bthank(?:s|\s+you)\s+for\s+(?:contacting|reaching\s+out|your\s+message)\b/i,
];

/** Typical of auto-replies but also of people: need two of them AND a fast arrival. */
const WEAK: RegExp[] = [
  /(?:נחזור|אחזור|נחזיר|נענה)\s+(?:אליך|אליכם|אלייך|לך|לכם)\s+(?:בהקדם|בקרוב|בהקדם\s+האפשרי)/u,
  /(?:אינ(?:י|נו)\s+זמינ\S*|לא\s+זמינ\S*)\s+כרגע|כרגע\s+(?:אני\s+|אנחנו\s+)?(?:לא|אינ\S+)\s+זמינ/u,
  /שעות\s+(?:ה)?(?:פעילות|קבלה)/u,
  /(?:ימים|בימים)\s+א['׳]?\s*[-–]\s*ה['׳]?/u,
  /נשמח\s+לעמוד\s+לשירותך|נשמח\s+לעזור\s+לך/u,
];

export const WEAK_MAX_SECONDS = 30;

export function isAutoReplyFilterEnabled(): boolean {
  return readEnv("ALLDOG_BOT_AUTO_REPLY_FILTER")?.toLowerCase() !== "false";
}

/**
 * secondsAfterOurMessage: from the bot's last message to this one (null = we never wrote → never an
 * auto-reply to us). Pure — tested.
 */
export function isCustomerAutoReply(text: string, secondsAfterOurMessage: number | null): boolean {
  if (secondsAfterOurMessage === null || secondsAfterOurMessage < 0) return false;
  const t = text.replace(/\s+/g, " ").trim();
  if (!t) return false;
  // A short question ("זו תשובה אוטומטית?") is the customer talking to the bot.
  if (/\?/.test(t) && t.length < 80) return false;
  if (STRONG.some((re) => re.test(t))) return true;
  const weak = WEAK.filter((re) => re.test(t)).length;
  return weak >= 2 && secondsAfterOurMessage <= WEAK_MAX_SECONDS;
}

export function autoReplyJournal(text: string): string {
  return `[וואטסאפ · בוט] התקבלה תשובה אוטומטית מהטלפון של הלקוח — לא נחשבת תשובה, הבוט לא ענה: "${text.replace(/\s+/g, " ").slice(0, 200)}"`;
}
