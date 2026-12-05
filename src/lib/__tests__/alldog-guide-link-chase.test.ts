/**
 * Or's test conversation, 5.12.2026: "אפשרי ביותר" was not a yes, "אתה שולח ?" / "לא שלחת" closed the
 * offer, and the bot wrote "הנה הקישור:" three times without a link.
 */
import { chasesGuideLink, claimsLinkWithoutUrl, dropLinkClaims, isYesToOffer } from "@/lib/alldog-bot/guide-offer";

describe("yes to the guide offer", () => {
  it.each([["אפשרי ביותר"], ["אפשרי"], ["בהחלט"], ["רוצה"], ["מעוניינת"], ["נשמח"], ["כן"], ["שלח"]])("%s → yes", (t) => {
    expect(isYesToOffer(t)).toBe(true);
  });
  it.each([["אפשרי לקבוע לשבוע הבא?"], ["לא תודה"], ["לא"], ["אפשר לשאול משהו?"]])("%s → not a yes", (t) => {
    expect(isYesToOffer(t)).toBe(false);
  });
});

describe("customer chases the link", () => {
  it.each([["אתה שולח ?"], ["אתה שולח?"], ["שולח?"], ["אתה לא שלחת"], ["שוב לא שלחת"], ["לא הגיע"], ["איפה הקישור?"], ["אין לינק"], ["עוד לא קיבלתי"]])("%s → chase", (t) => {
    expect(chasesGuideLink(t)).toBe(true);
  });
  it.each([["שולח לך תמונה של הכלב"], ["לא, תודה"], ["הוא לא שולח ידיים"], ["פודל טוי בן 5 שנים"]])("%s → not a chase", (t) => {
    expect(chasesGuideLink(t)).toBe(false);
  });
});

describe("model promises a link without one", () => {
  it.each([["כן, הנה המדריך על משיכה ברצועה:"], ["סליחה, הנה הקישור:"], ["סליחה על זה, הנה הקישור:"], ["מצרף לך את המאמר"]])("%s → claim", (t) => {
    expect(claimsLinkWithoutUrl(t)).toBe(true);
  });
  it("a real URL or no promise → no claim", () => {
    expect(claimsLinkWithoutUrl("הנה הקישור: https://all-dog.co.il/x")).toBe(false);
    expect(claimsLinkWithoutUrl("רשמתי, באיזו עיר?")).toBe(false);
  });
  it("the promise line is dropped, the rest stays", () => {
    expect(dropLinkClaims("סליחה, הנה הקישור:")).toBe("");
    expect(dropLinkClaims("מעולה 🙂\nהנה המדריך:\nאם יש שאלות, אני פה")).toBe("מעולה 🙂\nאם יש שאלות, אני פה");
  });
});
