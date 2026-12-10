import { closingText, closingWithTransition, withClosing } from "@/lib/alldog-bot/handoff";
import { asksPrice } from "@/lib/alldog-bot/logic";
import { practicalStyle } from "@/lib/alldog-bot/reply-hygiene";
import { nextQuestionFor, speaksOfFemaleDog } from "@/lib/alldog-bot/language";

// Item 48 — review of the real conversations 6–9/12.
describe("the closing is always the fixed text", () => {
  const closing = closingWithTransition(closingText("מחר בבוקר", "f"));

  test("the model's own closing (no time, no punctuation) is replaced", () => {
    const model = "אני מעביר את כל הפרטים לנציגה.\nרשמתי הכל אני דואג שנציגת AllDog תחזור בטלפון.";
    const out = withClosing(model, closing);
    expect(out).toBe(closing);
    expect(out).toContain("מחר בבוקר");
    expect(out.match(/מעביר את כל הפרטים/g)).toHaveLength(1);
  });

  test("an answer before the model's closing is kept", () => {
    const out = withClosing("כן, אנחנו מגיעים לחולון. מעולה, רשמתי הכל 🙏 אני דואג שנציגת AllDog תחזור אלייך", closing);
    expect(out).toBe(`כן, אנחנו מגיעים לחולון.\n\n${closing}`);
  });

  test("the fixed closing given as the model text stays one closing", () => {
    const c = closingText("בהקדם", "m");
    expect(withClosing(c, c)).toBe(c);
  });
});

describe("a dropped emoji never glues two clauses", () => {
  test("comma instead of the emoji", () => {
    const out = practicalStyle("רשמתי הכל 🙏 אני דואג שנציגה תחזור", { priorBotTexts: ["היי 🙂", "נעים מאוד 🐶"] });
    expect(out).toBe("רשמתי הכל, אני דואג שנציגה תחזור");
  });
});

describe("price question", () => {
  test("climbing on furniture is not a price question", () => {
    expect(asksPrice("היא התחילה לעלות על רהיטים ולנשוך")).toBe(false);
    expect(asksPrice("הוא רוצה לעלות על הספה")).toBe(false);
  });
  test("real price questions still count", () => {
    expect(asksPrice("כמה זה אמור לעלות?")).toBe(true);
    expect(asksPrice("מה העלות?")).toBe(true);
    expect(asksPrice("אשמח למחירון")).toBe(true);
    expect(asksPrice("כמה עולה אילוף?")).toBe(true);
  });
});

describe("a female dog is asked about in the feminine", () => {
  test("detection", () => {
    expect(speaksOfFemaleDog(["יש לי כלבה בת שנה"])).toBe(true);
    expect(speaksOfFemaleDog(["הכלב שלי נובח"])).toBe(false);
    expect(speaksOfFemaleDog(["הכלב שלי תוקף את הכלבה של השכנים"])).toBe(false);
  });
  test("questions", () => {
    expect(nextQuestionFor("he", ["dog_name"], { female: true })).toBe("איך קוראים לכלבה?");
    expect(nextQuestionFor("he", ["breed_age"], { female: true })).toBe("איזה גזע היא, ובת כמה?");
    expect(nextQuestionFor("he", ["dog_name"])).toBe("איך קוראים לכלב?");
    expect(nextQuestionFor("he", ["city"], { female: true })).toBe("באיזו עיר?");
  });
});
