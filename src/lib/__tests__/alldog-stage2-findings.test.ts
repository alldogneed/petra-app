/** Or's second test conversation, 5.12.2026 (after #reset). */
import { enforceOpening, FIRST_CONTENT_QUESTION, OPENING_GREETING, OPENING_LINE } from "@/lib/alldog-bot/prompt";
import { alreadyWithRep, isQuestion } from "@/lib/alldog-bot/general-rules";
import { dropRepeatedClosingLines } from "@/lib/alldog-bot/handoff";

describe("first reply that is only the greeting", () => {
  it("content in the first message → greeting + the first question", () => {
    expect(enforceOpening(true, "היי יש לי כלב שמושך ברצועה", OPENING_GREETING)).toBe(`${OPENING_GREETING}\n\n${FIRST_CONTENT_QUESTION}`);
  });
  it("greeting + a body stays as is; a bare greeting still gets the full opening line", () => {
    const r = `${OPENING_GREETING}\n\nאיך קוראים לכלב?`;
    expect(enforceOpening(true, "היי יש לי כלב שמושך ברצועה", r)).toBe(r);
    expect(enforceOpening(true, "היי", OPENING_GREETING)).toBe(OPENING_LINE);
  });
});

describe("already with a rep", () => {
  it("a question about the callback is not 'talking'", () => {
    expect(alreadyWithRep("אז מתי הנציגה מדברת איתי? הנציגה מדברת איתי יותר מדי? יותר מאוחר?")).toBeNull();
    expect(alreadyWithRep("מתי הנציגה מדברת איתי")).toBeNull();
  });
  it("a real report still counts", () => {
    expect(alreadyWithRep("הנציגה כבר מדברת איתי")).toBe("talking");
    expect(alreadyWithRep("היא כבר התקשרה אליי")).toBe("talking");
  });
});

describe("question detection", () => {
  it.each([["על איזה מודל אתה"], ["איזה גזע זה"], ["מתי היא מתקשרת"], ["אתה בוט ?"]])("%s → question", (t) => {
    expect(isQuestion(t)).toBe(true);
  });
  it("details are not questions", () => {
    expect(isQuestion("פוינטר גרמני בן 3")).toBe(false);
  });
});

describe("closing never twice", () => {
  it("the model's copy of the closing line is dropped, the serious answer stays", () => {
    const t =
      "זה מצב רציני ואני מתייחס אליו בהתאם. צריך להפריד בין מקס לתינוק\nרשמתי הכל 🙏 אני דואג שנציגת AllDog תחזור בטלפון ביום ראשון בבוקר. אם יש עוד משהו בינתיים, אפשר לכתוב לי פה";
    expect(dropRepeatedClosingLines(t)).toBe("זה מצב רציני ואני מתייחס אליו בהתאם. צריך להפריד בין מקס לתינוק");
  });
});
