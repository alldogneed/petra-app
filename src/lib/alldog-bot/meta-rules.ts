/**
 * AllDog — conversation rules for Meta Lead Ads leads (part 1, Or 5.12.2026). Pure, tested.
 * Flag: ALLDOG_META_BOT_RULES_ENABLED (off by default). Applies only to a conversation whose lead is
 * linked from a Meta LeadIntake (created OR merged) — see meta-conversation.ts. The "אחריות כתובה"
 * wording fix applies to every bot conversation, but also only while the flag is on.
 */
import { readEnv } from "@/lib/read-env";
import { addDaysYmd, israelInstant, israelParts, weekdayOfYmd } from "@/lib/alldog/time";
import { isShabbatOrHoliday, isHolidayBlock, type QuietBlock } from "@/lib/alldog/missed-call-rules";
import { META_TEXTS, type MetaWhen } from "@/lib/alldog-bot/meta-texts";
import { asksBoarding } from "@/lib/alldog-bot/reply-rules";
import { asksPrice } from "@/lib/alldog-bot/logic";

export function isMetaBotRulesEnabled(): boolean {
  return readEnv("ALLDOG_META_BOT_RULES_ENABLED")?.toLowerCase() === "true";
}

// ─── Racheli's hours: ONE value (Or) — also used by the part-4 watchdog ─────────────────

export const RACHELI_HOURS = { days: [0, 1, 2, 3, 4], open: "09:00", close: "19:00" } as const;

/** Sun–Thu 09:00–19:00, never on Shabbat / a holiday block ("חג" in the business calendar). */
export function isWithinRacheliHours(d: Date, holidays: QuietBlock[] = []): boolean {
  const p = israelParts(d);
  if (!(RACHELI_HOURS.days as readonly number[]).includes(p.weekday)) return false;
  if (p.hhmm < RACHELI_HOURS.open || p.hhmm >= RACHELI_HOURS.close) return false;
  return !holidays.some((b) => isHolidayBlock(b) && b.startAt.getTime() <= d.getTime() && b.endAt.getTime() > d.getTime());
}

/**
 * Part 4: milliseconds of Racheli's hours between two instants (Sun–Thu 09:00–19:00 Israel, minus
 * holiday blocks). A message at night counts from 09:00 of the next business day. Pure — tested.
 */
export function racheliHoursMsBetween(start: Date, end: Date, holidays: QuietBlock[] = []): number {
  if (end.getTime() <= start.getTime()) return 0;
  // Holiday blocks, merged so overlapping blocks are not subtracted twice.
  const blocks = holidays
    .filter(isHolidayBlock)
    .map((b) => [b.startAt.getTime(), b.endAt.getTime()] as [number, number])
    .sort((a, b) => a[0] - b[0])
    .reduce<Array<[number, number]>>((acc, cur) => {
      const last = acc[acc.length - 1];
      if (last && cur[0] <= last[1]) last[1] = Math.max(last[1], cur[1]);
      else acc.push([cur[0], cur[1]]);
      return acc;
    }, []);
  let total = 0;
  const endYmd = israelParts(end).ymd;
  let ymd = israelParts(start).ymd;
  for (let i = 0; i < 400 && ymd <= endYmd; i++, ymd = addDaysYmd(ymd, 1)) {
    if (!(RACHELI_HOURS.days as readonly number[]).includes(weekdayOfYmd(ymd))) continue;
    const a = Math.max(israelInstant(ymd, RACHELI_HOURS.open).getTime(), start.getTime());
    const b = Math.min(israelInstant(ymd, RACHELI_HOURS.close).getTime(), end.getTime());
    if (b <= a) continue;
    let seg = b - a;
    for (const [hs, he] of blocks) seg -= Math.max(0, Math.min(b, he) - Math.max(a, hs));
    total += Math.max(0, seg);
  }
  return total;
}

/** "בהקדם" / "אחרי השבת" / "אחרי החג" for the fixed texts. */
export function metaWhen(d: Date, holidays: QuietBlock[] = []): MetaWhen {
  if (holidays.some((b) => isHolidayBlock(b) && b.startAt.getTime() <= d.getTime() && b.endAt.getTime() > d.getTime())) return "after_holiday";
  return isShabbatOrHoliday(d) ? "after_shabbat" : "soon";
}

// ─── The 12-message cap ──────────────────────────────────────────────────────────────────

/** Bot messages per Meta conversation, the first template and reminders included (one WhatsApp message = one). */
export const META_BOT_MESSAGE_CAP = 12;

/** The next bot message would be the cap-th → it is msg #2 and the conversation goes to Racheli. */
export function capReachedWithNext(botMessagesSoFar: number): boolean {
  return botMessagesSoFar + 1 >= META_BOT_MESSAGE_CAP;
}

// ─── Price ──────────────────────────────────────────────────────────────────────────────

const PRIVATE_LESSONS_RE = /שיעור(?:ים)?\s+פרטי|מפגש(?:ים)?\s+פרטי|שיעור\s+בודד|מפגש\s+בודד/u;

export type MetaPriceRoute = "none" | "list" | "from_price" | "follow_up";

/**
 * - no price question → none
 * - private lessons / boarding asked explicitly → "list" (the existing price list flow)
 * - general / intensive, msg #5 not sent yet → "from_price" (msg #5)
 * - any price question after msg #5 → "follow_up" (msg #6 + handoff); no negotiation in chat
 */
export function metaPriceRoute(batchTexts: string[], priorBotTexts: string[]): MetaPriceRoute {
  const asked = batchTexts.filter((t) => asksPrice(t));
  if (!asked.length) return "none";
  if (asked.some((t) => PRIVATE_LESSONS_RE.test(t) || asksBoarding(t))) return "list";
  return priorBotTexts.some((t) => t.includes(META_TEXTS.price)) ? "follow_up" : "from_price";
}

/** Only a price question (≤ 8 words a message, no "<name> מ<city>") → the fixed #5 alone; else #5 + the model's answer. */
export function isPriceOnlyBatch(batchTexts: string[]): boolean {
  return batchTexts.length > 0 && batchTexts.every((t) => asksPrice(t) && t.trim().split(/\s+/).length <= 8);
}

/** "הנחה", "יותר זול", "מה כלול" — never negotiated in chat: a follow-up after msg #5. */
const PRICE_NEGOTIATION_RE = /הנח[הות]|יותר\s+זול|להוריד\s+(?:ב)?מחיר|מה\s+(?:זה\s+)?כולל|מה\s+כלול|תשלומים|לפרוס/u;
export function isPriceFollowUp(text: string, priorBotTexts: string[]): boolean {
  return priorBotTexts.some((t) => t.includes(META_TEXTS.price)) && PRICE_NEGOTIATION_RE.test(text);
}

// ─── "אחריות כתובה" → "אחריות מקצועית" (all inflections; every conversation, flag on) ──────

/** Pure — tested: "האחריות הכתובה" → "האחריות המקצועית", "אחריות בכתב" → "אחריות מקצועית"; other "אחריות" untouched. */
export function fixWrittenWarranty(text: string): string {
  return text
    .replace(/(^|[^\p{L}])([ובלמשה]{0,3})אחריות\s+(ה?)כתובה(?![\p{L}])/gu, (_m, pre: string, prefix: string, h: string) => `${pre}${prefix}אחריות ${h}מקצועית`)
    .replace(/(^|[^\p{L}])([ובלמשה]{0,3})אחריות\s+בכתב(?![\p{L}])/gu, (_m, pre: string, prefix: string) => `${pre}${prefix}אחריות מקצועית`);
}
