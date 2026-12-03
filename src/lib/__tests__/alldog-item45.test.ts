/**
 * Item 45 (אדם, 2–3/12): the customer asked to close the request, and the bot answered "סגרתי את
 * הפנייה" + "איך קוראים לכלב?" seven times, then a reminder, a partial closing and a callback
 * promise — until he threatened. A close request now stops the bot after ONE confirmation.
 */
import { declinesToWrite, isStopRequest, saysNoMoreQuestions, STOP_CONFIRMATION, DECLINE_ACK } from "@/lib/alldog-bot/logic";

describe("a request to close / stop — every message אדם wrote", () => {
  it.each([
    "זה לא משנה תסגור את הפנייה",
    "אני לא רוצה הפנייה לא חשובה יותר",
    "זה לא משנה אני לא רוצה",
    "סתום",
    "הנה אתה רואה כמה אתה מפגר",
    "אם אתה שולח עוד שאלה אחת אני יהרוג את הכלב",
    "דייייייי הוא לא לא אוכל הוא אוכל פשוט אני לא יכול",
    "הפנייה לא רלוונטית יותר",
    "לא רלוונטי",
    "תפסיק לשאול שאלות",
    "אל תחזרו אליי",
    "תבטלו את הפנייה",
    "לא רוצה",
    "תורידו אותי מהרשימה",
    "לא מעוניין",
    "די",
  ])("%s", (t) => expect(isStopRequest(t)).toBe(true));

  it.each([
    "הכלב לא מפסיק לנבוח",
    "די הרבה זמן הוא ככה",
    "הוא לא רוצה לצאת לטיול",
    "הכלבה לא רוצה לאכול",
    "הוא חופר בגינה",
    "לא צריך אילוף אינטנסיבי, רק הדרכה",
    "הגזע לא רלוונטי לדעתי",
    "נתניה",
    "כן",
    "לא יודע",
  ])("not a stop: %s", (t) => expect(isStopRequest(t)).toBe(false));

  it("one confirmation, with no question in it", () => {
    expect(STOP_CONFIRMATION).not.toContain("?");
    expect(saysNoMoreQuestions(STOP_CONFIRMATION)).toBe(true);
  });
});

describe("'לא אוכל' as the whole message = I can't, not 'the dog doesn't eat'", () => {
  it.each(["לא אוכל", "לא אני לא יכול", "לא יכול עכשיו", "לא יכולה כרגע"])("%s", (t) => expect(declinesToWrite(t)).toBe(true));
  it.each(["הכלב לא אוכל כבר יומיים", "הוא לא אוכל", "לא אוכל יבש רק רטוב"])("not: %s", (t) => expect(declinesToWrite(t)).toBe(false));
  it("the answer has no question", () => expect(DECLINE_ACK).not.toContain("?"));
});

describe("a reply that says 'closed / no more questions' never gets a question appended", () => {
  it.each([
    "סגרתי את הפנייה ואף אחד לא יחזור אליך. אם תרצה עזרה עם הכלב בהמשך, אפשר לכתוב פה",
    "סליחה. הפנייה סגורה ואף אחד לא יחזור אליך",
    "אתה צודק, וסליחה על זה. אין יותר שאלות, וכתבתי לנציגה שלא צריך לחזור אליך",
    "רשמתי שהפנייה לא רלוונטית יותר ושלא צריך לחזור אליך, ולא אשאל שום דבר נוסף",
    "מכאן אני לא שולח יותר הודעות",
  ])("%s", (t) => expect(saysNoMoreQuestions(t)).toBe(true));
  it.each(["רשמתי. באיזו עיר?", "הנציגה תחזור בטלפון", "נעים מאוד לאה"])("normal reply: %s", (t) => expect(saysNoMoreQuestions(t)).toBe(false));
});
