/**
 * AllDog WhatsApp bot — 16/12 conversations (pulse check, 17/12).
 *  - Ron 4976: "נשיכות מתוך משחק, …, קפיצות על אנשים" was read as a bite on a person → the first reply
 *    was only "היי, כאן צוות AllDog", with no question.
 *  - Miri 3990: "כבר דיברנו אני ונציג מזמן" was not read as "already with a rep" → the bot asked
 *    name, city and breed again.
 */
import { enforceOpening, ensureFirstReplyAsks, FIRST_CONTENT_QUESTION, mentionsHumanBite, SAFETY_GREETING } from "@/lib/alldog-bot/prompt";
import { isSeriousIncident } from "@/lib/alldog-bot/logic";
import { withoutPlayBiting } from "@/lib/alldog-bot/bite";
import { alreadyWithRep } from "@/lib/alldog-bot/general-rules";

const RON = [
  "היי צהריים טובים 😊",
  "רציתי להתייעץ לגבי גור חדש שהצלנו מהתעללות, שנכנס למשפחה שבה כבר יש כלב בוגר.",
  "• מרשל (הבוגר): כלב קטן ומאוד מחונך, עם עניינים קלים כמו נביחות וקפיצות מתוך התלהבות כשמישהו נכנס הביתה (כנעני מעורב)",
  "• בובי (הגור): בן 7 חודשים, שוקל כבר 25 קילו ולא מסורס יש לו לא מעט אתגרים התנהגותיים – נשיכות מתוך משחק, הרס של רהיטים, קפיצות על אנשים מהתרגשות, והרבה משיכות וחוסר הקשבה בטיולים",
  "נשמח לשמוע איך אפשר להתחיל לעבוד איתם ולבנות ביניהם קשר בריא",
].join("\n");

describe("puppy play biting is not a bite on a person (Ron 4976)", () => {
  it("Ron's message is neither a human bite nor a serious incident", () => {
    expect(mentionsHumanBite(RON)).toBe(false);
    expect(isSeriousIncident([RON])).toBe(false);
  });

  it.each([
    "נשיכות מתוך משחק",
    "הגור נושך במשחק כל הזמן",
    "יש לו נשיכות גורים והוא קופץ על אנשים",
    "נשיכות של משחק ומשיכות ברצועה",
  ])("play biting: %s", (text) => {
    expect(isSeriousIncident([text])).toBe(false);
    expect(mentionsHumanBite(text)).toBe(false);
  });

  it.each([
    "הכלב נשך את הבן שלי ביד",
    "הוא נושך במשחק את הילד ביד",
    "היתה נשיכה לאורח שבא אלינו",
    "הכלבה תקפה את השכן",
  ])("a real bite on a person stays one: %s", (text) => {
    expect(mentionsHumanBite(text)).toBe(true);
    expect(isSeriousIncident([text])).toBe(true);
  });

  it("an attack on dogs is still serious", () => {
    expect(isSeriousIncident(["הוא תוקף כלבים בטיול"])).toBe(true);
  });

  it("only the play phrase is removed", () => {
    expect(withoutPlayBiting("נשיכות מתוך משחק, הרס של רהיטים")).toContain("הרס של רהיטים");
  });
});

describe("a first reply is never a bare greeting", () => {
  const bite = "הכלב נשך את הבן שלי ביד";

  it("safety greeting with nothing after it gets the first question", () => {
    expect(enforceOpening(true, bite, "היי, כאן AllDog 🙂")).toBe(`${SAFETY_GREETING}\n\n${FIRST_CONTENT_QUESTION}`);
  });

  it.each(["היי, כאן צוות AllDog", "היי, מה קורה? כאן צוות AllDog 🙂", "היי, כאן צוות AllDog 🙏"])(
    "only a greeting left at the end: %s",
    (text) => {
      expect(ensureFirstReplyAsks(true, text)).toBe(`${text.trim()}\n\n${FIRST_CONTENT_QUESTION}`);
    }
  );

  it("a reply with content is left as it is", () => {
    const reply = "היי, כאן צוות AllDog\n\nנשמע שבובי צריך גבולות ברורים. באיזו עיר אתם?";
    expect(ensureFirstReplyAsks(true, reply)).toBe(reply);
  });

  it("not the first reply → untouched", () => {
    expect(ensureFirstReplyAsks(false, "היי, כאן צוות AllDog")).toBe("היי, כאן צוות AllDog");
  });
});

describe("already talking with a rep (Miri 3990)", () => {
  it.each(["כבר דיברנו אני ונציג מזמן", "דיברתי עם נציג", "כבר דיברנו עם הנציג", "הנציג כבר התקשר", "אבל נציגה דיברה איתי"])(
    "%s → talking",
    (text) => {
      expect(alreadyWithRep(text)).toBe("talking");
    }
  );

  it.each(["עוד לא דיברתי עם נציג", "אשמח שנציג יחזור אליי", "הכלב נובח כשמישהו מדבר איתי"])("%s → null", (text) => {
    expect(alreadyWithRep(text)).toBeNull();
  });
});
