/** Item 46 (review of 29/11–3/12): a doubled greeting and a Hebrew closing in an English chat. */
import { enforceOpening, isLinkOnly, FIRST_CONTENT_QUESTION, OPENING_GREETING, OPENING_LINE } from "@/lib/alldog-bot/prompt";
import { detectLanguage, echoesBot } from "@/lib/alldog-bot/language";

describe("1. no doubled greeting (1953, 2/12)", () => {
  it("a first message that is only a link gets Or's opening", () => {
    expect(isLinkOnly("https://youtube.com/shorts/VYLB7itKq7U?si=abc")).toBe(true);
    expect(isLinkOnly("תראו את זה https://youtube.com/x")).toBe(false);
    expect(enforceOpening(true, "https://youtube.com/shorts/VYLB7itKq7U", "היי, מה קורה?")).toBe(OPENING_LINE);
  });
  it("a bare greeting the model wrote is not sent after the greeting", () => {
    // Or's test 5.12: the first message already told about the dog → the first question, not "אשמח לשמוע בקצרה".
    expect(enforceOpening(true, "הכלב נובח כל הלילה", "היי, מה קורה?")).toBe(`${OPENING_GREETING}\n\n${FIRST_CONTENT_QUESTION}`);
    expect(enforceOpening(true, "הכלב נובח כל הלילה", "היי, מה קורה?\nאיך קוראים לכלב?")).toBe(`${OPENING_GREETING}\n\nאיך קוראים לכלב?`);
    expect(enforceOpening(true, "הכלב נובח כל הלילה", "איך קוראים לכלב?")).toBe(`${OPENING_GREETING}\n\nאיך קוראים לכלב?`);
  });
});

describe("2. the language follows the conversation (9621, 30/11)", () => {
  const bot1 = "היי! כאן צוות AllDog 🙂 אשמח לשמוע בקצרה על הכלב";
  const bot2 = "איך קוראים לכלב?";
  const echo = "היי!  כאן צוות AllDog 🙂 אשמח לשמוע בקצרה  על כלב איך קוראים לכלב!  אפשר גם. להקליט הועדה קולית יותר נוח";
  const botEn = "Sorry for the confusion! AllDog is a dog training company, and we work with families at home all over central Israel";
  it("the bot's own text pasted back is not the customer's language", () => {
    expect(echoesBot(echo, [bot1, bot2, "אפשר גם להקליט הודעה קולית אם יותר נוח"])).toBe(true);
    expect(echoesBot("הכלב שלי נובח כל הלילה ואני לא ישן", [bot1, bot2])).toBe(false);
  });
  it("Meta's canned English + an echo + '?' → the language the bot was answering in", () => {
    const user = ["I'm interested. Can I learn more?", echo, "?"];
    expect(detectLanguage(user, { botTexts: [bot1, bot2, "אפשר גם להקליט הודעה קולית אם יותר נוח", botEn, "?"], botFreeTexts: [bot1, bot2, botEn] })).toBe("en");
  });
  it("a normal Hebrew conversation stays Hebrew; the customer's own language still wins", () => {
    expect(detectLanguage(["היי", "הכלב שלי נובח כל הלילה"], { botTexts: [bot1], botFreeTexts: [bot1] })).toBe("he");
    expect(detectLanguage(["I'm interested. Can I learn more?"], { botTexts: [bot1], botFreeTexts: [bot1] })).toBe("he");
    expect(detectLanguage(["My dog barks all night long"], { botTexts: [bot1] })).toBe("en");
    expect(detectLanguage(["הכלב שלי נובח כל הלילה"], { botTexts: [botEn], botFreeTexts: [botEn] })).toBe("he");
  });
});
