/**
 * AllDog — part 1: Meta lead conversation rules (Or, 5.12.2026). Pure pieces only.
 */
import { META_TEXTS, metaText, allMetaTexts } from "@/lib/alldog-bot/meta-texts";
import {
  isMetaBotRulesEnabled,
  isWithinRacheliHours,
  metaWhen,
  capReachedWithNext,
  META_BOT_MESSAGE_CAP,
  metaPriceRoute,
  isPriceFollowUp,
  isPriceOnlyBatch,
  fixWrittenWarranty,
} from "@/lib/alldog-bot/meta-rules";
import { findPolicyIssues } from "@/lib/alldog-bot/logic";

/** Israel is UTC+2 in December. */
const il = (ymd: string, hhmm: string) => new Date(`${ymd}T${hhmm}:00+02:00`);

describe("fixed texts — byte-equal to Or's approved wording", () => {
  it.each([
    ["closing", "מעולה , רשמנו הכל 🙂 נציגה מהצוות תחזור אליכם טלפונית בהקדם ותסביר על התהליך."],
    ["cap", "רשמנו את כל מה שכתבתם 🙂 מכאן נציגה מהצוות ממשיכה איתכם , ותחזור אליכם טלפונית בהקדם."],
    ["otherArea", "רשמנו 🙂 נבדוק מי מהמאלפים שלנו זמין באזור שלכם ונחזור אליכם."],
    ["human", "בשמחה 🙂 העברנו לנציגה מהצוות , והיא תחזור אליכם טלפונית בהקדם."],
    ["price", "החל מ-5,500 ש״ח עם אחריות מקצועית. את המחיר המדויק קובעים אחרי שיחה קצרה עם הצוות."],
    ["priceFollowUp", "על המחיר נציגה מהצוות תסביר לכם בטלפון. העברנו לה , והיא תחזור אליכם בהקדם."],
    ["busy", "נראה שאתם עסוקים כרגע 🙂 נציגה מהצוות תחזור אליכם טלפונית בהקדם."],
    ["afterHours", "קיבלנו 🙂 הצוות יחזור אליכם ביום העסקים הבא."],
    ["stop", "סגרנו את הפנייה ולא נפנה אליכם יותר. אם תרצו עזרה בהמשך , אפשר לכתוב לנו כאן."],
    ["failed", "קיבלנו את ההודעה 🙂 נציגה מהצוות תחזור אליכם בהקדם."],
  ] as const)("#%s", (key, text) => {
    expect(META_TEXTS[key]).toBe(text);
    expect(metaText(key)).toBe(text);
  });

  it("exactly 10 texts (+ Shabbat/holiday variants of 6), none invites writing to the bot again", () => {
    expect(Object.keys(META_TEXTS)).toHaveLength(10);
    expect(allMetaTexts()).toHaveLength(10 + 6 * 2);
    for (const t of allMetaTexts()) expect(t).not.toMatch(/אני כאן|לכתוב לי/u);
  });

  it("Shabbat / holiday swap only in 1, 2, 4, 6, 7, 10", () => {
    for (const k of ["closing", "cap", "human", "priceFollowUp", "busy", "failed"] as const) {
      expect(metaText(k, "after_shabbat")).toBe(META_TEXTS[k].replace("בהקדם", "אחרי השבת"));
      expect(metaText(k, "after_holiday")).toBe(META_TEXTS[k].replace("בהקדם", "אחרי החג"));
      expect(metaText(k, "after_shabbat")).not.toContain("בהקדם");
    }
    for (const k of ["otherArea", "price", "afterHours", "stop"] as const) {
      expect(metaText(k, "after_shabbat")).toBe(META_TEXTS[k]);
      expect(metaText(k, "after_holiday")).toBe(META_TEXTS[k]);
    }
  });

  it("price text is not blocked by the promise / price policy filter", () => {
    expect(findPolicyIssues(META_TEXTS.price)).toEqual([]);
  });
});

describe("Racheli's hours (Sun–Thu 09:00–19:00)", () => {
  // 6.12.2026 = Sunday, 10.12 = Thursday, 11.12 = Friday, 12.12 = Saturday
  it.each([
    ["2026-12-06", "09:00", true],
    ["2026-12-06", "08:59", false],
    ["2026-12-06", "18:59", true],
    ["2026-12-06", "19:00", false],
    ["2026-12-10", "12:00", true],
    ["2026-12-11", "12:00", false],
    ["2026-12-12", "12:00", false],
  ])("%s %s → %s", (ymd, hhmm, inside) => {
    expect(isWithinRacheliHours(il(ymd, hhmm))).toBe(inside);
  });

  it("a holiday block in the calendar = outside hours; a non-holiday block does not", () => {
    const at = il("2026-12-07", "12:00");
    const block = (reason: string) => ({ startAt: il("2026-12-07", "00:00"), endAt: il("2026-12-08", "00:00"), reason });
    expect(isWithinRacheliHours(at, [block("חג חנוכה")])).toBe(false);
    expect(isWithinRacheliHours(at, [block("חופשה")])).toBe(true);
    expect(metaWhen(at, [block("חג חנוכה")])).toBe("after_holiday");
    expect(metaWhen(at)).toBe("soon");
  });
});

describe("12-message cap (all bot messages of the conversation)", () => {
  it("the 12th bot message is the cap text", () => {
    expect(META_BOT_MESSAGE_CAP).toBe(12);
    expect(capReachedWithNext(10)).toBe(false);
    expect(capReachedWithNext(11)).toBe(true);
    expect(capReachedWithNext(15)).toBe(true);
  });
});

describe("price routing", () => {
  it("no price question → none", () => {
    expect(metaPriceRoute(["יש לי כלב שנובח"], [])).toBe("none");
  });
  it("general / intensive price → from_price (#5) the first time", () => {
    expect(metaPriceRoute(["כמה זה עולה?"], [])).toBe("from_price");
    expect(metaPriceRoute(["מה המחיר של אילוף אינטנסיבי?"], [])).toBe("from_price");
  });
  it("any price question after #5 → follow_up (#6 + Racheli)", () => {
    expect(metaPriceRoute(["ומה המחיר בדיוק?"], [META_TEXTS.price])).toBe("follow_up");
  });
  it("private lessons / boarding → existing list flow", () => {
    expect(metaPriceRoute(["כמה עולה שיעור פרטי?"], [])).toBe("list");
    expect(metaPriceRoute(["כמה עולה פנסיון?"], [])).toBe("list");
  });
  it("price-only batch vs a longer message with details", () => {
    expect(isPriceOnlyBatch(["כמה זה עולה?"])).toBe(true);
    expect(isPriceOnlyBatch(["מה המחיר?", "כמה עולה אילוף?"])).toBe(true);
    expect(isPriceOnlyBatch(["רקסי בן שנתיים ונובח על כל מי שעובר, כמה זה עולה?"])).toBe(false);
    expect(isPriceOnlyBatch(["כמה עולה?", "אנחנו מחולון"])).toBe(false);
    expect(isPriceOnlyBatch([])).toBe(false);
  });
  it("negotiation is a follow-up only after #5", () => {
    expect(isPriceFollowUp("יש הנחה?", [META_TEXTS.price])).toBe(true);
    expect(isPriceFollowUp("אפשר בתשלומים?", [META_TEXTS.price])).toBe(true);
    expect(isPriceFollowUp("יש הנחה?", [])).toBe(false);
    expect(isPriceFollowUp("תודה רבה", [META_TEXTS.price])).toBe(false);
  });
});

describe("\"אחריות כתובה\" → \"אחריות מקצועית\"", () => {
  it.each([
    ["יש אחריות כתובה על התהליך", "יש אחריות מקצועית על התהליך"],
    ["האחריות הכתובה שלנו", "האחריות המקצועית שלנו"],
    ["באחריות כתובה", "באחריות מקצועית"],
    ["והאחריות הכתובה חשובה", "והאחריות המקצועית חשובה"],
    ["נותנים אחריות בכתב.", "נותנים אחריות מקצועית."],
    ["אחריות כתובה", "אחריות מקצועית"],
  ])("%s", (input, out) => {
    expect(fixWrittenWarranty(input)).toBe(out);
  });

  it.each([
    ["האחריות לתוצאה עליכם"],
    ["האחריות להגיע ליעדים עליו"],
    ["זו אחריות של כולנו"],
    ["אחריות כתובות"],
  ])("other \"אחריות\" left untouched: %s", (input) => {
    expect(fixWrittenWarranty(input)).toBe(input);
  });
});

describe("flag", () => {
  const ENV = { ...process.env };
  afterEach(() => {
    process.env = { ...ENV };
  });
  it("off by default; only \"true\" turns it on", () => {
    delete process.env.ALLDOG_META_BOT_RULES_ENABLED;
    expect(isMetaBotRulesEnabled()).toBe(false);
    process.env.ALLDOG_META_BOT_RULES_ENABLED = "1";
    expect(isMetaBotRulesEnabled()).toBe(false);
    process.env.ALLDOG_META_BOT_RULES_ENABLED = "true";
    expect(isMetaBotRulesEnabled()).toBe(true);
  });
});
