/**
 * Item 47 (3747, 6/12): "אשמח לשמוע על המסלולים והמחירים" + "והאם מגיע לצפון?" got the greeting and a
 * price answer with no question — the "?" of "היי, מה קורה?" counted as the reply's question.
 */
import { ensureEndsWithQuestion } from "@/lib/alldog-bot/language";

const Q = "מה הכי מפריע לך כרגע אצל הכלב?";
const GREETING = "היי, מה קורה? כאן צוות AllDog 🙂";

describe("a reply before the closing ends with a real question", () => {
  it("the greeting's '?' does not count", () => {
    const reply = `${GREETING}\n\nשיחת הייעוץ בטלפון בחינם. אבחון בבית עולה 350 ₪.`;
    expect(ensureEndsWithQuestion(reply, Q)).toBe(`${reply}\n\n${Q}`);
  });
  it("a question after the greeting is kept as is", () => {
    const reply = `${GREETING}\n\nאיך קוראים לכלב?`;
    expect(ensureEndsWithQuestion(reply, Q)).toBe(reply);
  });
  it("no greeting: unchanged behaviour", () => {
    expect(ensureEndsWithQuestion("רשמתי.", Q)).toBe(`רשמתי.\n\n${Q}`);
    expect(ensureEndsWithQuestion("באיזו עיר?", Q)).toBe("באיזו עיר?");
    expect(ensureEndsWithQuestion("רשמתי.", null)).toBe("רשמתי.");
  });
});
