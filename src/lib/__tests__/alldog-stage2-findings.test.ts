/** Or's second test conversation, 5.12.2026 (after #reset). */
import { BOT_QUESTION_ANSWER, EITHER_QUESTION_ANSWER, enforceIdentityAnswer, enforceOpening, FIRST_CONTENT_QUESTION, HUMAN_QUESTION_ANSWER, identityAnswerFor, isFirstBotReply, OPENING_GREETING, OPENING_LINE } from "@/lib/alldog-bot/prompt";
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

describe("identity questions (Or, 5.12)", () => {
  it("fixed texts", () => {
    expect(BOT_QUESTION_ANSWER).toBe("כן, אני עוזר אוטומטי של צוות AllDog 🙂 נציגה אנושית מהצוות תחזור אליך טלפונית.");
    expect(HUMAN_QUESTION_ANSWER).toBe("לא, אני עוזר אוטומטי של צוות AllDog 🙂 נציגה אנושית מהצוות תחזור אליך טלפונית.");
  });
  it.each(["בן אדם או בוט ?", "אתה בן אדם או בוט?", "בוט או בן אדם?"])("%s → either answer (new wording)", (t) => {
    expect(EITHER_QUESTION_ANSWER).toBe("אני עוזר אוטומטי של צוות AllDog 🙂 נציגה אנושית מהצוות תחזור אליך טלפונית.");
    expect(identityAnswerFor(t)).toBe(EITHER_QUESTION_ANSWER);
    expect(enforceIdentityAnswer(t, "אני העוזר המנהלתי, לא בן אדם\nאיך קוראים לכלב?")).toBe(`${EITHER_QUESTION_ANSWER}\n\nאיך קוראים לכלב?`);
  });
  it.each(["אתה בוט ?", "אתה בוט?", "את בוט", "זה בוט?", "אני מדבר עם בוט?", "אני מתכתבת עם רובוט?"])("%s → bot answer", (t) =>
    expect(identityAnswerFor(t)).toBe(BOT_QUESTION_ANSWER));
  it.each(["אני מדבר עם בן אדם ?", "אני מדבר עם בן אדם?", "אתה בן אדם?", "מדברת עם מישהו אמיתי?", "אני מדבר עם נציג?"])("%s → human answer", (t) =>
    expect(identityAnswerFor(t)).toBe(HUMAN_QUESTION_ANSWER));
  it.each(["אני מדבר עם בעלי", "הכלב בוטה", "אני מדבר עם הכלב כל היום", "באיזה AI אתה משתמש?"])("%s → no fixed answer", (t) =>
    expect(identityAnswerFor(t)).toBeNull());
  it("the model's own wording is replaced, the next question is kept", () => {
    const out = enforceIdentityAnswer("אני מדבר עם בן אדם ?", "אני העוזר המנהלתי של המשרד\nאיך קוראים לכלב?");
    expect(out).toBe(`${HUMAN_QUESTION_ANSWER}\n\nאיך קוראים לכלב?`);
  });
});

describe("isFirstBotReply", () => {
  it("brand-new chat the customer opened → true", () => expect(isFirstBotReply(["user"], false)).toBe(true));
  it("Meta lead (template sent, customer answers) → false, so \"איך קוראים לך…\" is never added", () => {
    expect(isFirstBotReply(["assistant", "user"], true)).toBe(false);
    expect(isFirstBotReply(["user"], true)).toBe(false);
    expect(enforceOpening(isFirstBotReply(["assistant", "user"], true), "היי יש לי כלב שמושך", OPENING_GREETING)).not.toContain(FIRST_CONTENT_QUESTION);
  });
  it("bot already replied → false", () => expect(isFirstBotReply(["user", "assistant", "user"], false)).toBe(false));
});
