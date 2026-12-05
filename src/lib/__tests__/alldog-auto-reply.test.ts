/** Or (5.12.2026): the customer's own WhatsApp Business auto-reply is not a reply. Wording decides; timing only strengthens. */
import { autoReplyJournal, isCustomerAutoReply, WEAK_MAX_SECONDS } from "@/lib/alldog-bot/auto-reply";

// The two real auto-replies from Or's phone (5.12, 12s after the Meta template).
const REAL_1 = "שלום 👋 תודה שפנית ל־AllDog × Petra 🐕📲 הפנייה שלך נקלטה במערכת שלנו. כדי שנתקדם, שלח: אזור | שירות ואחזור אליכם בהקדם 🙏";
const REAL_2 = "היי , הגעת ל־AllDog × Petra – המרכז הישראלי להתנהגות הכלב 🐕📲 שעות הפעילות: א׳–ה׳ 09:00–18:00";

describe("isCustomerAutoReply", () => {
  it.each([[REAL_1], [REAL_2]])("real auto-reply → true (any timing): %s", (t) => {
    expect(isCustomerAutoReply(t, 12)).toBe(true);
    expect(isCustomerAutoReply(t, 3600)).toBe(true);
  });

  it.each([
    "זוהי הודעה אוטומטית. נחזור אליך בהקדם",
    "Thank you for contacting us! We'll get back to you soon.",
    "I'm out of office until Sunday",
  ])("other known auto-reply wordings → true: %s", (t) => expect(isCustomerAutoReply(t, 200)).toBe(true));

  it.each([
    ["היי, כן! קוראים לי דנה והכלב רקס", 10],
    ["כן בטח", 5],
    ["אני בעבודה, אחזור אליך בהקדם", 10],
    ["משיכה ברצועה, הוא מושך כל הזמן", 8],
    ["זו תשובה אוטומטית?", 10],
    ["אתה בוט?", 4],
  ])("real customer answering fast → false: %s (%ss)", (t, s) => expect(isCustomerAutoReply(t, s as number)).toBe(false));

  it("two weak signals: auto only when fast", () => {
    const t = "כרגע לא זמינה, אחזור אליך בהקדם";
    expect(isCustomerAutoReply(t, WEAK_MAX_SECONDS - 5)).toBe(true);
    expect(isCustomerAutoReply(t, WEAK_MAX_SECONDS + 60)).toBe(false);
  });

  it("timing alone never decides", () => {
    expect(isCustomerAutoReply("אוקיי", 1)).toBe(false);
    expect(isCustomerAutoReply("שלום", 0)).toBe(false);
  });

  it("we never wrote first → never an auto-reply", () => {
    expect(isCustomerAutoReply(REAL_1, null)).toBe(false);
  });

  it("journal line quotes the text", () => {
    expect(autoReplyJournal(REAL_1)).toContain("תשובה אוטומטית");
    expect(autoReplyJournal(REAL_1)).toContain("תודה שפנית");
  });
});

it("\"תודה שפנית ל…\" alone is enough", () => expect(isCustomerAutoReply("תודה שפנית לעסק שלנו 🙏", 500)).toBe(true));
