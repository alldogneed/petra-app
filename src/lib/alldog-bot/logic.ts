/**
 * AllDog WhatsApp bot — pure rules (no DB, no network). Unit-tested in
 * src/lib/__tests__/alldog-bot.test.ts.
 */
import { dropMetaNarration, practicalStyle } from "@/lib/alldog-bot/reply-hygiene";
import { withoutPlayBiting } from "@/lib/alldog-bot/bite";

// ─── Inbound message classification ──────────────────────────────────────────

/** The subset of a Meta Cloud API inbound message we read. */
export interface MetaInboundMessage {
  id?: string;
  from?: string;
  timestamp?: string;
  type?: string;
  text?: { body?: string };
  button?: { text?: string };
  interactive?: { button_reply?: { title?: string }; list_reply?: { title?: string } };
  audio?: { id?: string; mime_type?: string; voice?: boolean };
  voice?: { id?: string; mime_type?: string };
  image?: { id?: string; mime_type?: string; caption?: string };
  sticker?: { id?: string; mime_type?: string; animated?: boolean };
  video?: { id?: string; mime_type?: string; caption?: string };
  document?: { id?: string; mime_type?: string; caption?: string; filename?: string };
  group_id?: string;
  context?: { group_id?: string };
}

export type InboundKind =
  | { kind: "text"; text: string }
  | { kind: "voice"; mediaId: string; mimeType: string | null }
  /** Item 39: a photo (or a still sticker) the bot looks at; caption = the text sent with it. */
  | { kind: "image"; mediaId: string; mimeType: string | null; caption: string | null }
  /** Video / document / location…: the rep sees it (mediaId when there is a file). */
  | { kind: "media"; label: string; mediaId?: string; mimeType?: string | null; caption?: string | null }
  | { kind: "ignore"; reason: string };

const MEDIA_LABELS: Record<string, string> = {
  audio: "הודעה קולית",
  voice: "הודעה קולית",
  image: "תמונה",
  video: "סרטון",
  document: "מסמך",
  sticker: "סטיקר",
  location: "מיקום",
  contacts: "איש קשר",
};

/** Text → reply; media → gentle "I read text only"; groups / statuses / system / reactions → ignored. */
export function classifyInbound(m: MetaInboundMessage): InboundKind {
  if (!m.id || !m.from) return { kind: "ignore", reason: "malformed" };
  if (m.group_id || m.context?.group_id || m.from.includes("@g.us")) return { kind: "ignore", reason: "group" };
  if (m.from === "status@broadcast" || m.from.includes("broadcast")) return { kind: "ignore", reason: "status" };
  switch (m.type) {
    case "text": {
      const t = m.text?.body?.trim();
      return t ? { kind: "text", text: t.slice(0, 4000) } : { kind: "ignore", reason: "empty" };
    }
    case "button": {
      const t = m.button?.text?.trim();
      return t ? { kind: "text", text: t.slice(0, 500) } : { kind: "ignore", reason: "empty" };
    }
    case "interactive": {
      const t = (m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title)?.trim();
      return t ? { kind: "text", text: t.slice(0, 500) } : { kind: "ignore", reason: "empty" };
    }
    case "audio":
    case "voice": {
      // Voice notes are transcribed (Or, item 28a); without a media id → the old "media" path.
      const media = m.audio ?? m.voice;
      if (media?.id) return { kind: "voice", mediaId: media.id, mimeType: media.mime_type ?? null };
      return { kind: "media", label: MEDIA_LABELS[m.type] };
    }
    case "image": {
      if (m.image?.id) return { kind: "image", mediaId: m.image.id, mimeType: m.image.mime_type ?? null, caption: m.image.caption?.trim().slice(0, 1000) || null };
      return { kind: "media", label: MEDIA_LABELS.image };
    }
    case "sticker": {
      // An animated sticker cannot be read as one picture → "thanks, attached" like a video.
      if (m.sticker?.id && !m.sticker.animated) return { kind: "image", mediaId: m.sticker.id, mimeType: m.sticker.mime_type ?? null, caption: null };
      return { kind: "media", label: MEDIA_LABELS.sticker, mediaId: m.sticker?.id, mimeType: m.sticker?.mime_type ?? null };
    }
    case "video":
    case "document": {
      const f = m.type === "video" ? m.video : m.document;
      return { kind: "media", label: MEDIA_LABELS[m.type], mediaId: f?.id, mimeType: f?.mime_type ?? null, caption: f?.caption?.trim().slice(0, 1000) || null };
    }
    default:
      if (m.type && MEDIA_LABELS[m.type]) return { kind: "media", label: MEDIA_LABELS[m.type] };
      return { kind: "ignore", reason: m.type ?? "unknown" }; // system, reaction, unsupported, …
  }
}

/**
 * Item 39 (Or, 27/10): a video / file the bot cannot open, or a photo that failed to download —
 * never "I only read text" / "I can't see pictures" (it exposed the bot and ignored Lola the dog).
 * The reply opens with this line and goes straight on with the next question.
 */
export const MEDIA_REPLY = "תודה ששלחת 🙂 צירפתי לפרטים בשביל הנציגה";

// ─── Images (Or, item 39) ─────────────────────────────────────────────────────

/** WaBotMessage.text of a photo until it is described ("[תמונה]" + the caption on its own line). */
export const IMAGE_PENDING_TEXT = "[תמונה]";
const IMAGE_TEXT_RE = /^\[תמונה(?::\s*([^\]\n]*))?\]/u;
const CAPTION_PREFIX = "כיתוב: ";

/** The stored text of a photo: "[תמונה: <what is in it>]" (+ "\nכיתוב: <caption>"). */
export function imageMessageText(description: string | null, caption: string | null): string {
  const head = description ? `[תמונה: ${description.replace(/[\[\]\n]+/g, " ").trim().slice(0, 300)}]` : IMAGE_PENDING_TEXT;
  return caption ? `${head}\n${CAPTION_PREFIX}${caption}` : head;
}

/** Parse a stored photo text back. */
export function parseImageMessageText(text: string): { description: string | null; caption: string | null } {
  const m = text.match(IMAGE_TEXT_RE);
  const captionLine = text.split("\n").find((l) => l.startsWith(CAPTION_PREFIX));
  return { description: m?.[1]?.trim() || null, caption: captionLine ? captionLine.slice(CAPTION_PREFIX.length).trim() || null : null };
}

/** How a photo reads in the history the model sees in later turns. */
export function imageHistoryText(text: string): string {
  const parsed = parseImageMessageText(text);
  const caption = parsed.caption;
  // Item 39 update: the rep's "נראית מעורבת …" is not shown to the model (it would echo a breed guess).
  const description = parsed.description
    ? parsed.description.replace(/,?\s*(?:נרא(?:ה|ית|ים|ות)\s+)?(?:כמו\s|(?:ו)?מעורב(?:ת|ים|ות)?|תערובת)[^,·]*/gu, "").replace(/^[\s,]+|[\s,]+$/g, "") || null
    : null;
  return [`(הלקוח שלח תמונה${description ? `: ${description}` : ""})`, caption].filter(Boolean).join("\n");
}

/** Context note for a turn whose new messages include photos the model receives as images. */
export const IMAGE_NOTE =
  "הלקוח שלח תמונה (מצורפת להודעה שלו). תגיב כמו אדם: מחמאה אחת קצרה וחמה על המראה, עם שם הכלב אם כבר ידוע, ואז ממשיכים: השאלה הבאה שחסרה, או אישור קצר אם הכול כבר נאסף. " +
  "גזע: רק אם הוא ברור וחד-משמעי (פודל, גולדן, לברדור, האסקי, בורדר קולי…) מותר לציין אותו במחמאה (\"איזה פודל מהמם 😍 גזע מדהים\"). מעורב או לא ברור לגמרי: לא מזכירים גזע ולא את המילה \"מעורב\", בלי \"נראה כמו\" — רק מחמאה (\"איזה כלב מדהים, יפה ממש 🙂\", \"לולה נראית מתוקה ממש\"). " +
  "המחמאה רק על המראה: בלי משקל, פרווה מוזנחת, בריאות או התנהגות מהתמונה, ובלי להבטיח משהו על סמך התמונה. " +
  "צילום מסך עם טקסט (הודעה ממאלף קודם, מסמך): קורא ומגיב לתוכן. נזק בבית (כורסה הרוסה וכו'): מגיב בטבעיות (\"אוי, הכורסה 🙈\") ושואל שאלה רלוונטית. " +
  "אף פעם לא אומרים שאתה בוט, שאתה קורא רק טקסט או שאתה לא רואה תמונות.";

/** Item 39 update (Or, 27/10): the owner already said the breed → that is the breed, never corrected. */
export function ownerBreedNote(breed: string): string {
  return `הבעלים אמרו שהגזע הוא "${breed.replace(/["\n]/g, " ").trim().slice(0, 60)}". הולכים לפי מה שהם אמרו, גם אם בתמונה זה נראה אחרת: לא מתקנים ולא מטילים ספק.`;
}

/** Item 39 update: a compliment was already given on an earlier photo → a very short reaction only. */
export const MORE_PHOTOS_NOTE =
  "כבר החמאת על תמונה קודמת בשיחה הזו. עכשיו תגובה קצרה מאוד (\"חמודה 🙂\", \"איזה חמוד\"), בלי לחזור על אותו נוסח, וממשיכים בשיחה.";

/** Item 39 update: "איזה גזע הוא לדעתך?" → no guessing. */
export const BREED_GUESS_ANSWER = "את זה המאלפים שלנו ידעו להגיד הכי טוב, הם יראו אותו באבחון 🙂";

/** The customer asks the bot to guess the breed. Pure — tested. */
export function asksBreedGuess(text: string): boolean {
  return /(?:איזה|מה(?:\s+ה)?)\s*גזע\s+(?:הוא|היא|זה|זו|זאת|לדעתך|לדעתכם|לדעתכן|יש\s+לו|יש\s+לה)|(?:לדעתך|לדעתכם)\s+(?:\S+\s+){0,2}ה?גזע|מה\s+(?:התערובת|הגזע)\s+(?:שלו|שלה)/u.test(text);
}

/** The breed-guess question gets the fixed answer first (the rest of the reply is kept). Pure — tested. */
export function enforceBreedAnswer(latestUserText: string, reply: string): string {
  if (!asksBreedGuess(latestUserText)) return reply;
  const core = BREED_GUESS_ANSWER.replace(/\s*🙂$/u, "");
  const rest = reply
    .split("\n")
    .filter((l) => !/גזע|מעורב|נראה\s+כמו|נראית\s+כמו/u.test(l))
    .join("\n")
    .trim();
  if (reply.includes(core)) return reply;
  return rest ? `${BREED_GUESS_ANSWER}\n${rest}` : BREED_GUESS_ANSWER;
}

const BREED_GUESS_RE = /(?:^|[\s,])(?:ו)?(?:מעורב(?:ת|ים|ות)?|תערובת)(?![\p{L}])|נרא(?:ה|ית|ים|ות)\s+כמו/u;

/**
 * Item 39 update: in a reply to a photo no "מעורב" / "תערובת" / "נראה כמו" — the sentence goes
 * (a clear breed in a compliment stays). Pure — tested.
 */
export const PLAIN_COMPLIMENT = "איזה כלב מדהים, יפה ממש 🙂";

export function dropBreedGuesses(text: string): string {
  let replaced = false;
  return text
    .split("\n")
    .map((line) =>
      line
        .split(/(?<=[.!?])\s+/u)
        .map((sentence) => {
          if (!BREED_GUESS_RE.test(sentence)) return sentence;
          // "לולה נראית מתוקה ממש" is fine: only "נראה כמו" / "מעורב" sentences go; the first one becomes a plain compliment.
          if (replaced) return "";
          replaced = true;
          return PLAIN_COMPLIMENT;
        })
        .filter(Boolean)
        .join(" ")
    )
    .filter((l, i, arr) => l.trim() || (i > 0 && arr[i - 1].trim()))
    .join("\n")
    .trim();
}

/** Context note when a photo / video / file could not be opened. */
export const UNREADABLE_MEDIA_NOTE =
  `הלקוח שלח קובץ (סרטון / מסמך / תמונה) שאין לך גישה לתוכן שלו. אל תאמר את זה. פתח בדיוק ב"${MEDIA_REPLY}" ומיד המשך בשיחה: השאלה הבאה שחסרה, או אישור קצר אם הכול כבר נאסף. בלי "היי" ובלי לחשוף מגבלה.`;

const LIMITATION_RE =
  /(יודע|יודעת|יכול|יכולה)\s+(?:לקרוא|לראות|לפתוח|לשמוע)\s+רק|רק\s+הודעות\s+טקסט|(?:לא|אינני|איני)\s+(?:יכול|יכולה|מסוגל|מסוגלת|יודע|יודעת)\s+(?:לראות|לפתוח|לצפות|לשמוע)|(?:לא|אינני)\s+רואה\s+(?:תמונות|את\s+התמונה|סרטונים)|(?:לא|אינני)\s+(?:מצליח|מצליחה)\s+(?:לפתוח|לראות|לשמוע|לצפות)|(?:התמונה|הקובץ|הסרטון)\s+לא\s+נפתח|can'?t\s+(?:open|see|view)\s+(?:the\s+)?(?:image|photo|picture|file)|אני\s+(?:רק\s+)?בוט/u;

/** A line that exposes a limitation ("אני יודע לקרוא רק טקסט", "אני לא יכול לראות תמונות", "אני בוט"). */
export function revealsLimitation(line: string): boolean {
  return LIMITATION_RE.test(line);
}

/**
 * Item 39: drop every sentence that exposes a limitation (the identity answer to a direct
 * "את/ה בוט?" is added by enforceIdentityAnswer after this and is kept).
 */
export function dropLimitationLines(text: string): string {
  return text
    .split("\n")
    .map((line) =>
      line
        .split(/(?<=[.!?])\s+/u)
        .filter((sentence) => !revealsLimitation(sentence))
        .join(" ")
    )
    .filter((l, i, arr) => l.trim() || (i > 0 && arr[i - 1].trim()))
    .join("\n")
    .trim();
}

/** "[סרטון]\nכיתוב: …" → "סרטון". */
export function mediaLabelOf(text: string): string {
  return (text.split("\n")[0] ?? "").replace(/^\[|\]$/g, "").trim() || "קובץ";
}

/** The caption line of a stored media message, if any. */
export function captionOf(text: string): string | null {
  const line = text.split("\n").find((l) => l.startsWith(CAPTION_PREFIX));
  return line ? line.slice(CAPTION_PREFIX.length).trim() || null : null;
}

/** Item 39.6: "היי" / "שלום" only in the first reply — mid-conversation the greeting word is dropped. */
export function dropMidConversationGreeting(text: string, isFirstReply: boolean): string {
  if (isFirstReply) return text;
  const out = text.replace(
    /^\s*(?:היי+|הי|שלום(?:\s+(?:שוב|לך|לכם))?|אהלן|הלו)(?:\s+([\p{L}]{2,12}))?\s*([,!.])\s*/u,
    (_m, name: string | undefined) => (name && !/^(שוב|לך|לכם)$/u.test(name) ? `${name}, ` : "")
  );
  return out.trim() ? out.trimStart() : text;
}

// ─── Voice notes (Or, item 28a) ───────────────────────────────────────────────

/** WaBotMessage.text of a voice note until it is transcribed. */
export const VOICE_PENDING_TEXT = "[הודעה קולית]";
/** WaBotMessage.text of a voice note that could not be transcribed. */
export const VOICE_FAILED_TEXT = "[הודעה קולית: התמלול נכשל]";
/** The bot's answer when it could not transcribe — never "נציגה תראה את ההודעה" (Or). */
export const VOICE_FAILED_REPLY = "לא הצלחתי לשמוע את ההקלטה 🙏 אפשר לכתוב לי בקצרה?";

export function isVoicePending(row: { kind: string; text: string }): boolean {
  return row.kind === "voice" && row.text === VOICE_PENDING_TEXT;
}
export function isVoiceFailed(row: { kind: string; text: string }): boolean {
  return row.kind === "voice" && (row.text === VOICE_FAILED_TEXT || row.text === VOICE_PENDING_TEXT);
}

/**
 * What the customer said in a message: the text, or a voice note's transcript.
 * null = media / a voice note that was not transcribed.
 */
export function customerWords(row: { kind: string; text: string }): string | null {
  if (row.kind === "text") return row.text;
  if (row.kind === "voice" && !isVoiceFailed(row)) return row.text;
  // Item 39: the caption of a photo is the customer's own words (the description is ours).
  if (row.kind === "image") return parseImageMessageText(row.text).caption;
  return null;
}

/** A transcript as the model sees it in the history. */
export function voiceHistoryText(transcript: string): string {
  return `(הודעה קולית, תומללה) ${transcript}`;
}

/** The lead journal line of a voice note: the transcript + the WhatsApp media id of the recording. */
export function voiceNoteLogText(mediaId: string, transcript: string | null): string {
  const body = transcript ? `תמלול: "${transcript.slice(0, 1500)}"` : "התמלול נכשל, הבוט ביקש מהלקוח לכתוב בקצרה";
  return `[וואטסאפ · בוט] 🎤 הודעה קולית · ${body} · מזהה הקלטה ב-WhatsApp: ${mediaId}`;
}

/** Cleans a speech-to-text result; empty / audio-event only → null (= failed). */
export function cleanTranscript(text: string | null | undefined): string | null {
  const t = (text ?? "")
    .replace(/\([^)]*\)/g, " ") // "(מוזיקה)", "(צחוק)" — audio events
    .replace(/\s+/g, " ")
    .trim();
  return t.replace(/[\p{P}\s]/gu, "").length >= 2 ? t.slice(0, 4000) : null;
}

// ─── Attribution line from the website's prefilled message ───────────────────

export interface ParsedAttribution {
  source: string | null;
  page: string | null;
  /** The message without the attribution line. */
  text: string;
}

const ATTRIBUTION_RE = /\(\s*הגעתי דרך\s*:\s*([^()]*?)\s*\)\s*$/u;

/** "…(הגעתי דרך: גוגל · /guides/aggression)" → { source: "גוגל", page: "/guides/aggression" }. */
export function parseAttributionLine(text: string): ParsedAttribution {
  const m = text.match(ATTRIBUTION_RE);
  if (!m) return { source: null, page: null, text: text.trim() };
  const parts = m[1].split(/\s*·\s*/).map((s) => s.trim()).filter(Boolean);
  return {
    source: parts[0]?.slice(0, 100) ?? null,
    page: parts.length > 1 ? parts.slice(1).join(" · ").slice(0, 300) : null,
    text: text.slice(0, m.index).trim(),
  };
}

// ─── Stop requests ───────────────────────────────────────────────────────────

const STOP_EXACT = new Set([
  "די", "די כבר", "די תודה", "תעצור", "תעצרי", "תעצרו", "עצור", "stop", "סטופ", "תפסיק", "תפסיקו",
  // Item 45 (אדם, 2–3/12): a bare refusal is a stop too.
  "לא רוצה", "אני לא רוצה", "לא צריך", "לא צריכה", "לא תודה", "עזוב", "עזבו", "עזבי", "סתום", "סתמי", "שתוק", "הסר", "הסירו", "ביטול",
  "לא רלוונטי", "לא רלוונטי יותר", "כבר לא רלוונטי", "זה לא רלוונטי", "זה כבר לא רלוונטי",
]);
const STOP_CONTAINS = [
  /לא\s+מעוניי(ן|נת|נים)/u, /תפסיק(ו)?\s+לשלוח/u, /תעצר(ו|י)?\s+(את\s+)?(ה)?בוט/u, /אל\s+תשלח(ו)?\s+לי/u,
  // Item 45: "תסגור את הפנייה", "הפנייה לא רלוונטית / לא חשובה יותר", "זה לא משנה אני לא רוצה",
  // "תפסיק לשאול", "דייייי", insults and threats — the bot goes quiet and a person takes over.
  /(?:תסגר|תסגור|תסגרי|תסגרו|לסגור|סגור|סגרו|תבטל|תבטלו|לבטל)\s+(?:לי\s+)?את\s+ה?(?:פנייה|פניה|בקשה|ליד|טופס)/u,
  /(?:ה?פנייה|ה?פניה)\s+(?:כבר\s+)?לא\s+(?:רלוונטי|רלוונטית|חשוב|חשובה|אקטואלי|אקטואלית)/u,
  /(?:^|\s)(?:זה\s+)?לא\s+משנה\s+(?:אני\s+)?לא\s+רוצה/u,
  /(?:אני\s+)?לא\s+רוצה\s+(?:ש(?:י|ת)חזרו|שיתקשרו|יותר|את\s+זה|כלום|שום\s+דבר)/u,
  /תפסיק(?:ו|י)?\s+(?:כבר\s+)?(?:לשאול|לכתוב|להציק|עם\s+ה?שאלות)/u,
  /(?:^|\s)די{2,}(?:\s|$)/u,
  /(?:^|\s)(?:סתום|סתמי|שתוק|מפגר|מפגרת|אידיוט|דביל)(?:\s|$)/u,
  /(?:אהרוג|יהרוג|ארצח|אתבע|אתלונן)/u,
  /אל\s+ת(?:חזרו|תקשרו|פנו|כתבו)\s+אלי/u,
  /(?:תורידו|תוריד|תמחקו|תמחק|הסירו|תסירו|תסיר)\s+אותי/u,
];

/**
 * "תעצור", "די", "לא מעוניין", "תסגור את הפנייה", "לא רלוונטי" (and close variants) → stop.
 * "די" only as the whole message. A description of the dog ("לא מפסיק לנבוח") is never a stop.
 */
export function isStopRequest(text: string): boolean {
  const norm = text.replace(/[!.,?…🙏🙂\s]+/gu, " ").trim().toLowerCase();
  if (STOP_EXACT.has(norm)) return true;
  return STOP_CONTAINS.some((re) => re.test(norm));
}

/** Item 45: the one confirmation a customer gets when he asks to close — then the bot is silent. */
export const STOP_CONFIRMATION = "סגרתי את הפנייה, לא נפנה אליך יותר. אם תרצה עזרה בהמשך, אפשר לכתוב לנו פה";

/**
 * Item 45: "לא אוכל" / "לא יכול עכשיו" as the WHOLE message answers "can you write here?" — it is
 * "I can't", never "the dog doesn't eat" (אדם 2/12 got a vet tip). Pure — tested.
 */
export function declinesToWrite(text: string): boolean {
  const norm = text.replace(/[!.,?…🙏🙂\s]+/gu, " ").trim();
  return /^(?:לא\s+)?(?:אני\s+)?לא\s+(?:אוכל|יכול|יכולה|נוח|זמין|זמינה)(?:\s+(?:עכשיו|כרגע|לכתוב|לדבר|היום))?$/u.test(norm);
}
/** The one answer to it — no question follows. */
export const DECLINE_ACK = "אין בעיה, הנציגה תחזור בטלפון";

/**
 * Item 45: a reply that says the request is closed / no more questions must never be followed by
 * a question (the code appended "איך קוראים לכלב?" to "סגרתי את הפנייה" seven times). Pure — tested.
 */
export function saysNoMoreQuestions(reply: string): boolean {
  return /סגרתי\s+את\s+ה?פנייה|ה?פנייה\s+סגורה|לא\s+(?:אשאל|שולח|אשלח|נפנה|אפנה)\s+(?:יותר|עוד|שום)|אין\s+יותר\s+שאלות|(?:אף\s+אחד\s+)?לא\s+יחזר(?:ו|ור)\s+אלי|לא\s+צריך\s+לחזור\s+אלי/u.test(reply);
}

// ─── Silence rules ───────────────────────────────────────────────────────────

export type ConversationStatus = "active" | "handoff" | "stopped";

export const WINDOW_MS = 24 * 60 * 60 * 1000;

/** Meta only delivers free text within 24h of the customer's last message. */
export function isWithin24hWindow(lastInboundAt: Date | null | undefined, now: Date = new Date()): boolean {
  return !!lastInboundAt && now.getTime() - lastInboundAt.getTime() < WINDOW_MS - 60_000; // 1 min margin
}

/** The bot speaks only in an active conversation, inside the 24h window. */
export function botMayReply(conv: { status: string; lastInboundAt: Date | null }, now: Date = new Date()): boolean {
  return conv.status === "active" && isWithin24hWindow(conv.lastInboundAt, now);
}

// ─── Debounce ────────────────────────────────────────────────────────────────

export const DEBOUNCE_MS = 6000;

/**
 * Wait for the quiet period, then continue only if `myMessageId` is still the latest
 * inbound message of the conversation (a newer one has its own run, which will answer both).
 */
export async function waitForQuiet(opts: {
  myMessageId: string;
  latestInboundId: () => Promise<string | null>;
  sleep: (ms: number) => Promise<void>;
  waitMs?: number;
}): Promise<boolean> {
  await opts.sleep(opts.waitMs ?? DEBOUNCE_MS);
  return (await opts.latestInboundId()) === opts.myMessageId;
}

// ─── Outgoing reply shaping ──────────────────────────────────────────────────

/** At most two WhatsApp messages: split on a blank line / newline, else at a sentence near the middle. */
export function splitReply(text: string, maxParts = 2): string[] {
  const clean = text.replace(/\r/g, "").replace(/\n{3,}/g, "\n\n").trim();
  if (!clean) return [];
  let parts = clean.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  if (parts.length === 1 && clean.includes("\n")) parts = clean.split("\n").map((p) => p.trim()).filter(Boolean);
  // Item 35: the link block ("כתבנו על זה מדריך:" + URL) stays in the message it belongs to.
  parts = parts.reduce<string[]>((acc, p) => {
    const prev = acc[acc.length - 1];
    const keepWithPrev =
      p.startsWith(GUIDE_LINK_INTRO) || /^https?:\/\//.test(p) || prev?.endsWith(GUIDE_LINK_INTRO) ||
      // Item 43: "המחירים בקצרה:" and its "•" lines are one message.
      /^[•·*-]\s/u.test(p) || /:\s*$/u.test(prev ?? "");
    if (prev !== undefined && keepWithPrev) acc[acc.length - 1] = `${prev}\n${p}`;
    else acc.push(p);
    return acc;
  }, []);
  if (parts.length === 1 && clean.length > 320) {
    const mid = Math.floor(clean.length / 2);
    const cuts = [...clean.matchAll(/[.?!🙂🐶🐾]\s+/gu)].map((m) => (m.index ?? 0) + m[0].length);
    const cut = cuts.sort((a, b) => Math.abs(a - mid) - Math.abs(b - mid))[0];
    if (cut && cut > 40 && cut < clean.length - 20) parts = [clean.slice(0, cut).trim(), clean.slice(cut).trim()];
  }
  if (parts.length <= maxParts) return parts;
  return [...parts.slice(0, maxParts - 1), parts.slice(maxParts - 1).join("\n")];
}

/** "Typing…" pause before a message: 2–8 seconds by length. */
export function typingDelayMs(text: string): number {
  return Math.round(Math.min(8000, Math.max(2000, 1200 + text.length * 45)));
}

/** Last guard on what the model wrote: no em dashes, no markdown bold, no trailing period. */
// ─── Item 39 addition (Or, 27/10): professional terms, with taste ────────────────────────

/** The bot's terms (never to correct the owner): owner's word → the term. */
export const TERM_GLOSSARY: Array<{ owner: string; term: string }> = [
  { owner: "בוכה", term: "מיילל / יללות" },
  { owner: "משתגע על כלבים", term: "תגובתי לכלבים" },
  { owner: "מושך", term: "משיכה ברצועה" },
  { owner: "פיפי בבית", term: "צרכים בבית / גמילה" },
  { owner: "נושך (גור)", term: "נשיכות משחק" },
  { owner: "מקנא על אוכל או צעצוע", term: "שמירה על משאבים" },
  { owner: "לא מקשיב", term: "לא מגיב לפקודות" },
  { owner: "קופץ על כולם", term: "קפיצות על אנשים" },
];
/** The professional terms of the glossary as they appear in a reply. */
export const PRO_TERM_RE = /יללות|מייל(?:ל|לת)|תגובתי(?:ות|ת)?|משיכה ברצועה|צרכים בבית|גמילה|נשיכות משחק|שמירה על משאבים|לא מגיב(?:ה)? לפקודות|קפיצות על אנשים/gu;

/** A sentence that corrects / relabels the owner's words ("זה נקרא יללות, לא בכי", "בעצם מה שאתה מתאר זה…"). */
const CORRECTION_RE =
  /(?:^|[\s,])זה\s+נקרא|נקרא(?:ת)?\s+(?:בשפה|במונחים)\s+מקצועי|המונח\s+(?:הנכון|המקצועי)|(?:בעצם|למעשה)\s+מה\s+ש(?:את|אתה|אתם|אתן)\s+מתאר(?:ת|ים|ות)?\s+(?:זה|הוא|היא|נקרא)|(?:,|\.)?\s*(?:ו)?לא\s+(?:בכי|פיפי|קנאה|דווקא|נקמה)[.!]?\s*$/u;
/** A diagnosis stuck on the customer's dog ("יש לו חרדת נטישה", "זו תוקפנות"). */
const DIAGNOSIS_LABEL_RE =
  /(?:יש\s+(?:לו|לה)|(?:הוא|היא)\s+(?:סובל|סובלת)\s+מ|(?:זו|זאת|זה)(?:\s+(?:כנראה|בעצם|פשוט))?|נשמע\s+(?:כמו|ש(?:זו|זה|יש\s+(?:לו|לה)))|מדובר\s+ב)\s*(?:ב)?(?:חרדת\s+נטישה|תוקפנות|חרדה\s+חברתית)/u;

export function correctsOwner(sentence: string): boolean {
  return CORRECTION_RE.test(sentence);
}
export function labelsDiagnosis(sentence: string): boolean {
  return DIAGNOSIS_LABEL_RE.test(sentence);
}

/** Drops sentences that correct the owner's word or label a diagnosis (item 39 addition). Pure — tested. */
export function dropCorrectionsAndLabels(text: string): string {
  return text
    .split("\n")
    .map((line) =>
      line
        .split(/(?<=[.!?])\s+/u)
        .filter((sentence) => !correctsOwner(sentence) && !labelsDiagnosis(sentence))
        .join(" ")
    )
    .filter((l, i, arr) => l.trim() || (i > 0 && arr[i - 1].trim()))
    .join("\n")
    .trim();
}

/** For the simulator / tests: terminology problems in a reply. */
export function findTerminologyIssues(text: string): string[] {
  const issues: string[] = [];
  for (const s of text.split(/(?<=[.!?])\s+|\n/u)) {
    if (correctsOwner(s)) issues.push(`תיקון של המילה של הבעלים: "${s.trim()}"`);
    if (labelsDiagnosis(s)) issues.push(`אבחנה מודבקת: "${s.trim()}"`);
  }
  return issues;
}

/** How many professional terms a text uses. */
export function proTermCount(text: string): number {
  return (text.match(PRO_TERM_RE) ?? []).length;
}

export function polishReply(text: string): string {
  return arrangeGuideLink(
    tidyPunctuation(
      fixHebrewSlips(dropCorrectionsAndLabels(dropMetaNarration(text)))
        .replace(/\*\*(.+?)\*\*/g, "$1")
        // Or's playbook: never "אל דאגה" (the model still reaches for it).
        .replace(/(^|[\s,])אל דאגה\s*[,!.]?\s*/gu, "$1")
    )
      .split("\n")
      .map((l) => l.replace(/\.\s*$/u, "").trimEnd())
      .join("\n")
      .trim()
  );
}

// ─── Item 35 (Dvir's conversation 25/10 19:31) ─────────────────────────────────────────

/** "300–350" / "4-6" / "2 – 3" (a range, not a phone number) → "300 עד 350". */
const NUMBER_RANGE_RE = /(?<![\d-])([1-9]\d{0,3})\s*[—–-]\s*(\d{1,4})(?![\d-])/gu;

/**
 * Item 35b: a dash between numbers is "עד" (never a comma); any other long dash is a comma; no
 * space before ? ! . , (the old " ?" style is gone). Pure — tested.
 */
export function tidyPunctuation(text: string): string {
  return text
    .replace(NUMBER_RANGE_RE, "$1 עד $2")
    .replace(/[ \t]*[—–][ \t]*/g, ", ")
    .replace(/[ \t]+([?!.,])/g, "$1")
    .replace(/,\s*,/g, ",")
    .replace(/,(?=[^\s\d])/g, ", ");
}

export const GUIDE_LINK_INTRO = "כתבנו על זה מדריך:";
const GUIDE_URL_RE = /https?:\/\/\S*all-dog\.co\.il[^\s)\]]*/u;
/** "כתבנו על זה מדריך:" / "אפשר לקרוא על זה כאן:" right before the link. */
const LINK_LEAD_RE = /(?:[,.]?\s*)(?:כתבנו\s+על\s+זה\s+(?:גם\s+)?מדריך|יש\s+לנו\s+(?:על\s+זה\s+)?מדריך(?:\s+על\s+זה)?|אפשר\s+לקרוא\s+(?:על\s+זה\s+)?(?:עוד\s+)?(?:כאן|פה|במדריך)|מדריך(?:\s+שלנו)?(?:\s+על\s+זה)?)\s*[:：]?\s*$/u;

/**
 * Or (26/10): a site link always looks tidy in the WhatsApp text — its own two lines at the end of
 * the paragraph it was in: "כתבנו על זה מדריך:" + the bare URL. Pure — tested.
 */
export function arrangeGuideLink(text: string): string {
  const m = text.match(GUIDE_URL_RE);
  if (!m || m.index === undefined) return text;
  const url = m[0].replace(/[.,!?:;]+$/u, "");
  const before = text.slice(0, m.index).replace(LINK_LEAD_RE, "").replace(/[ \t]+$/u, "");
  const after = text.slice(m.index + m[0].length).replace(/^[.,!?:;]*[ \t]*/u, "");
  // The rest of the link's own line stays on that line; the link block goes right after it.
  const nl = after.indexOf("\n");
  const restOfLine = (nl < 0 ? after : after.slice(0, nl)).trim();
  const lines = after.slice(nl < 0 ? after.length : nl).replace(/^\n/u, "");
  const lineHead = `${before}${restOfLine ? `${before && !before.endsWith("\n") ? " " : ""}${restOfLine}` : ""}`.replace(/\n+$/u, "");
  const block = `${GUIDE_LINK_INTRO}\n${url}`;
  return [lineHead.trim() ? `${lineHead.trimEnd()}\n${block}` : block, lines].filter((x) => x.trim()).join("\n").trim();
}

/** Messages of a conversation → alternating user/assistant turns (consecutive same-role merged). */
export function toChatTurns(
  rows: Array<{ role: string; text: string }>
): Array<{ role: "user" | "assistant"; content: string }> {
  const out: Array<{ role: "user" | "assistant"; content: string }> = [];
  for (const r of rows) {
    const role: "user" | "assistant" = r.role === "assistant" || r.role === "human" ? "assistant" : "user";
    const text = r.role === "human" ? `[נציג/ה כתב/ה]: ${r.text}` : r.text;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content += `\n${text}`;
    else out.push({ role, content: text });
  }
  while (out.length && out[0].role !== "user") out.shift();
  return out;
}

// ─── Hebrew slips (Or's test 24/10 12:58: "חודחודשיים", "נציגה … שתיצרו") ─────────────

const L = "\\p{L}";
const WORD_RE = new RegExp(`[${L}\\p{M}'׳״"-]+`, "gu");

/** "חודחודשיים" = a 3+ letter start written twice ("חוד" + "חודשיים"). */
function mergedStutter(word: string): string | null {
  const w = word.replace(/^[\p{P}]+|[\p{P}]+$/gu, "");
  for (let n = 3; n <= Math.floor(w.length / 2); n++) {
    const head = w.slice(0, n);
    const rest = w.slice(n);
    if (rest.startsWith(head) && rest.length >= n + 2) return rest;
  }
  return null;
}

export interface TextIssue {
  kind: "duplicate_word" | "merged_word" | "wrong_form" | "number_gender";
  text: string;
}

/** Wrong word forms that came back from the model (Or, item 28d): "מחטף" → "חוטף". */
const WRONG_FORMS: Array<[RegExp, string]> = [
  [/(?<![\p{L}])(ו|ש|וש)?מחטף(?![\p{L}])/gu, "$1חוטף"],
  [/(?<![\p{L}])(ו|ש|וש)?מחטפת(?![\p{L}])/gu, "$1חוטפת"],
];

/** Feminine number + masculine noun: "חמש חודשים" → "חמישה חודשים" (item 28d). */
const MASC_NUMBERS: Record<string, string> = {
  שלוש: "שלושה",
  ארבע: "ארבעה",
  חמש: "חמישה",
  שש: "שישה",
  שבע: "שבעה",
  תשע: "תשעה",
  עשר: "עשרה",
  שתי: "שני",
};
const MASC_NOUNS = "חודשים|שבועות|ימים|מפגשים|אימונים|שיעורים|טיולים|ילדים|כלבים|גורים";
const NUMBER_GENDER_RE = new RegExp(`(?<![\\p{L}])(ו|ה|וה|ב|ל|כ)?(${Object.keys(MASC_NUMBERS).join("|")})(\\s+)(${MASC_NOUNS})(?![\\p{L}])`, "gu");

/** Doubled words ("של של") and merged stutters ("חודחודשיים") — used by the tests and the simulator. */
export function findTextIssues(text: string): TextIssue[] {
  const issues: TextIssue[] = [];
  const words = text.match(WORD_RE) ?? [];
  for (let i = 0; i < words.length; i++) {
    if (i > 0 && words[i].length > 1 && words[i] === words[i - 1]) issues.push({ kind: "duplicate_word", text: `${words[i]} ${words[i]}` });
    if (mergedStutter(words[i])) issues.push({ kind: "merged_word", text: words[i] });
  }
  for (const [re] of WRONG_FORMS) for (const m of text.matchAll(re)) issues.push({ kind: "wrong_form", text: m[0] });
  for (const m of text.matchAll(NUMBER_GENDER_RE)) issues.push({ kind: "number_gender", text: m[0] });
  return issues;
}

/**
 * Deterministic fixes the model sometimes needs: a doubled word, a merged stutter, and verbs
 * that must agree with "נציגה" (feminine singular): "נציגה … שתיצרו קשר" → "שתיצור".
 */
export function fixHebrewSlips(text: string): string {
  let out = text
    // "של של" → "של" (same word twice in a row, single space between).
    .replace(new RegExp(`(^|[^${L}])([${L}]{2,})\\s+\\2(?=[^${L}]|$)`, "gu"), "$1$2")
    .replace(new RegExp(`[${L}]{8,}`, "gu"), (w) => mergedStutter(w) ?? w);
  for (const [re, to] of WRONG_FORMS) out = out.replace(re, to);
  out = out.replace(NUMBER_GENDER_RE, (_m, pre: string | undefined, num: string, sp: string, noun: string) => `${pre ?? ""}${MASC_NUMBERS[num]}${sp}${noun}`);
  // Within one sentence after נציגה / נציגת / הנציגה: the verb is feminine singular.
  out = out.replace(/(נציג[הת](?:[^.?!\n]{0,60}?\s)?)([שו]?)(?:יצרו|תיצרו|יצור)(?=\s|[,.?!]|$)/gu, "$1$2תיצור");
  out = out.replace(/(נציג[הת](?:[^.?!\n]{0,60}?\s)?)([שו]?)(?:יחזרו|תחזרו|יחזור)(?=\s|[,.?!]|$)/gu, "$1$2תחזור");
  return out;
}

// ─── Conversation-level guards (Or's test 24/10 12:58) ─────────────────────────────────

const PRAISE = "(?:שם\\s+(?:מקסים|יפה|מתוק|מהמם|חמוד|מושלם)|(?:אחלה|מעולה|מהמם|יפה|נהדר)\\s+גזע|גזע\\s+(?:מעולה|מהמם|יפה|מקסים|נהדר|מדהים)|מעולה|מקסים|מקסימה|יופי|נהדר|אחלה|איזה\\s+כיף)";
/** "יוקי , שם מקסים" / "גאולים , מעולה" — a short echo of what the customer said + a compliment. */
const MIRROR_RE = new RegExp(`^([^,.!?\\n]{1,30}?)\\s*,\\s*(?:איזה\\s+)?${PRAISE}\\s*[!.]*\\s*(?:🙂|🐶|🐾|😍)?\\s*`, "u");
/** "איזה שם מקסים !" on its own. */
const NAME_PRAISE_RE = /^(?:איזה\s+)?שם\s+(?:מקסים|יפה|מתוק|מהמם|חמוד|מושלם)\s*[!.]*\s*(?:🙂|🐶|🐾|😍)?\s*/u;

function praiseMatch(line: string): RegExpMatchArray | null {
  return line.match(NAME_PRAISE_RE) ?? line.match(MIRROR_RE);
}

/** How many echo + compliment openings a text has (one per line at most). */
export function countMirrorPraise(text: string): number {
  return text.split("\n").filter((l) => praiseMatch(l.trim())).length;
}

export const SURNAME_QUESTION_RE = /שם\s+(?:ה)?משפחה/u;

// ─── Item 26 (Or): no repeated bot message, no invented familiarity ────────────────────

/** Comparable form of a bot line: letters + digits only. */
function normLine(line: string): string {
  return line.replace(/[^\p{L}\p{N}]+/gu, "");
}

/** Bot lines already sent in this conversation (normalized). */
function sentLines(priorBotTexts: string[]): Set<string> {
  const out = new Set<string>();
  for (const t of priorBotTexts) {
    out.add(normLine(t));
    for (const l of t.split(/\n+/)) out.add(normLine(l));
  }
  return out;
}

/** A bot message identical to an earlier bot message of the same conversation — never sent twice. */
export function isRepeatedMessage(text: string, priorBotTexts: string[]): boolean {
  const n = normLine(text);
  return n.length >= 6 && sentLines(priorBotTexts).has(n);
}

/** "מכירים את זה טוב" and friends: the bot does not know this dog / case — no invented familiarity. */
export const INVENTED_FAMILIARITY_RE = /(?<![\p{L}])(?:ו)?(?:אנחנו\s+)?מכירים(?![\p{L}])/u;
const FAMILIARITY_FIXES: Array<[RegExp, string]> = [
  [/(?<![\p{L}])(ו)?(?:אנחנו\s+)?מכירים\s+(?:את\s+)?(?:זה|הגזע(?:\s+הזה)?|המקרה(?:\s+הזה)?|הבעיה(?:\s+הזאת|\s+הזו)?|אותו|אותה|את\s+הסוג\s+הזה)(?:\s+(?:טוב|היטב|מצוין))?/gu, "$1שומעים על זה הרבה"],
  [/(?<![\p{L}])(ו)?(?:אנחנו\s+)?מכירים(?:\s+(?:טוב|היטב))?(?![\p{L}])/gu, "$1שומעים על זה הרבה"],
];

export function removeInventedFamiliarity(text: string): string {
  let out = text;
  for (const [re, to] of FAMILIARITY_FIXES) out = out.replace(re, to);
  return out;
}

// ─── Item 27 (Or's tests 24/10 14:41–15:02) ─────────────────────────────────────────────

/** The customer mentioned Tel Aviv — the only city where the neighbourhood is asked (27a). */
export const TEL_AVIV_RE = /תל[\s-]?אביב|(?<![\p{L}])ת["״׳']?א(?![\p{L}])|יפו/u;

/** The city question in any plural / combined form → the fixed singular one (27a + 27d). */
export function fixCityQuestion(line: string, telAviv: boolean): string {
  let out = line
    // "באיזו עיר ובאיזו שכונה אתם גרים ?" / "איפה אתם גרים ?" / "באיזו עיר אתם ?"
    .replace(/(?<![\p{L}])(?:ו)?(?:איפה|באיזו\s+עיר(?:\s+ו(?:באיזו\s+)?שכונה)?|באיזה\s+אזור)\s+(?:אתם|את|אתה)(?:\s+(?:גרים|גרה|גר|נמצאים|נמצאת|נמצא))?(?:\s+בדיוק)?\s*\?/gu, "באיזו עיר?")
    // "באיזו שכונה אתם גרים בתל אביב ?" → the Tel Aviv question
    .replace(/(?<![\p{L}])באיזו\s+שכונה(?:\s+(?:אתם|את|אתה))?(?:\s+(?:גרים|גרה|גר))?(?:\s+בתל\s+אביב)?\s*\?/gu, "באיזו שכונה בתל אביב?");
  if (!telAviv) {
    // Outside Tel Aviv the neighbourhood is never asked.
    out = out
      .replace(/(?<![\p{L}])עיר\s+ו(?:באיזו\s+|איזו\s+)?שכונה/gu, "עיר")
      .replace(/(?<![\p{L}])עיר\s+\+\s+שכונה/gu, "עיר");
  }
  return out;
}

/** Prices / routes: only when the customer asked (27c). */
export const PRICE_ASKED_RE = /כמה\s+(?:זה\s+)?(?:עולה|עולים|יעלה|כסף)|מחיר|עלות|תמחור|₪|שקל|כמה\s+זה(?![\p{L}])|מסלול|אינטנסיבי|שיעורים|פנסיון/u;
const PRICE_LINE_RE = /₪|\d{3}\s*ש["״]?ח|(?<![\p{L}])מחיר/u;
const GUIDE_LINK_RE = /https?:\/\/\S*all-dog\.co\.il\S*/u;

/** "אחלה, פתח תקווה באזור שלנו 🙂" — a short acknowledgement on its own line (27f). */
const FILLER_START_RE = /^(?:אחלה|מעולה|סבבה|מצוין|יופי|נהדר|טוב|אוקיי|אוקי|הבנתי|מושלם|בסדר גמור)(?![\p{L}])/u;
export function isFillerLine(line: string): boolean {
  const t = line.trim();
  if (!t || /\?/.test(t)) return false;
  const words = t.replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean).length;
  return words <= 9 && (FILLER_START_RE.test(t) || /באזור\s+שלנו/u.test(t));
}

export interface GuardContext {
  /** The customer's messages so far (for prices / Tel Aviv). */
  userTexts?: string[];
  /** What the customer already gave — those questions are not asked again (29b). */
  known?: KnownFacts;
  /** Item 41: the customer asked about prices in THIS batch → money sentences are never trimmed. */
  priceAskedNow?: boolean;
  /** Item 44: a safety case (bite, a child at risk) — the serious sentence and the safety tip stay. */
  safety?: boolean;
}

/**
 * Applied to every bot reply with the bot's earlier messages:
 *   a. no line the bot already sent in this conversation (item 26);
 *   b. at most ONE echo + compliment ("יוקי , שם מקסים", "רועה גרמני , אחלה גזע") in the whole
 *      conversation, and no invented familiarity ("מכירים את זה" → "שומעים על זה הרבה");
 *   27b. never a surname question (the name the customer gives is enough);
 *   27a/d. the city question is "באיזו עיר?" (neighbourhood only in Tel Aviv), never plural;
 *   27c. no price line unless the customer asked; the guide link at most once and never in the
 *        first reply;
 *   27f. no stand-alone filler line ("אחלה, פתח תקווה באזור שלנו 🙂") next to a real line.
 */
// ─── Item 29 (Or's test 24/10 16:13) ─────────────────────────────────────────

const NAME_PRAISE_WORDS =
  "(?:מקסים|יפה|יפהפה|מתוק|מהמם|חמוד|מושלם|חזק|מגניב|מיוחד|מעולה|נהדר|אדיר|מדהים|קלאסי|טוב|מצוין|מצויין|מקורי|מצחיק|שווה)";
const NAME_PRAISE_PARTS = [
  // "באלו , שם חזק !" / "באלו, איזה שם חזק 🙂" at the start of a line
  new RegExp(`^[^,.!?\\s]{1,15}(?:\\s+[^,.!?\\s]{1,15})?\\s*,\\s*(?:איזה\\s+)?שם\\s+${NAME_PRAISE_WORDS}(?:\\s+(?:יש\\s+(?:לו|לה)|לכלב|לכלבה))?\\s*[!.]*\\s*(?:🙂|🐶|🐾|😍|💪)?\\s*`, "u"),
  // "שם חזק !" / "איזה שם מקסים" anywhere
  new RegExp(`(?:^|[,.!]\\s*|\\s)(?:איזה\\s+)?שם\\s+${NAME_PRAISE_WORDS}(?:\\s+(?:יש\\s+(?:לו|לה)|לכלב|לכלבה))?\\s*[!.]*\\s*(?:🙂|🐶|🐾|😍|💪)?\\s*`, "gu"),
];

/** Removes a compliment on the dog's name (Or, item 29e). Pure — tested. */
export function stripNamePraise(line: string): string {
  let out = line;
  for (const re of NAME_PRAISE_PARTS) out = out.replace(re, (m) => (/^[,.!]/.test(m) ? " " : m.startsWith(" ") ? " " : ""));
  out = out.replace(/\s{2,}/g, " ").replace(/^\s*[,.]\s*/, "").trim();
  // "ובאיזו עיר ?" left after "באלו , שם חזק !" → "באיזו עיר ?"
  return out !== line.trim() ? out.replace(/^ו(?=(?:באיזו|באיזה|איך|איזה|איזו|מה|בן|בת|כמה|ממתי|מתי)(?![\p{L}]))/u, "") : out;
}

export interface KnownFacts {
  city?: boolean;
  dogName?: boolean;
}

/** A question about something the customer already gave → dropped / trimmed (29b). Pure — tested. */
export function dropKnownQuestion(line: string, known: KnownFacts): string {
  let out = line;
  if (known.city && /\?/.test(out) && /(?:באיזו|איזו)\s+עיר|באיזה\s+אזור|איפה\s+(?:את|אתה|אתם)\s+(?:גר|גרה|גרים)|מאיפה\s+(?:את|אתה|אתם)/u.test(out)) return "";
  if (known.dogName) {
    // "…, ואיך קוראים לכלב ?" → keep the rest; a line asking only the dog's name → dropped.
    out = out.replace(/\s*,?\s*ו?איך\s+קוראים\s+ל(?:ה)?כלב(?:ה)?\s*\?/u, "?").replace(/\s+\?/g, "?");
    if (/^\s*(?:ו)?(?:איך\s+קוראים\s+ל(?:ה)?כלב(?:ה)?|מה\s+(?:ה)?שם\s+(?:של\s+)?(?:ה)?כלב(?:ה)?)\s*\?\s*$/u.test(out)) return "";
  }
  return out.trim() === "?" ? "" : out;
}

const NOT_A_NAME = new Set(["אני", "אנחנו", "גר", "גרה", "גרים", "הוא", "היא", "כלב", "כלבה", "זה", "יש", "לא", "כן", "רק", "שלום", "היי"]);

/**
 * A short answer "<שם> מ<מקום>" ("באלו מקרני שומרון") = a name + the city (29b). Pure — tested.
 * Returns null when the text is anything else.
 */
export function parseNamePlace(text: string): { name: string; place: string } | null {
  const m = text.trim().match(/^([\p{L}'׳"״-]{2,15})\s+מ([\p{L}'׳"״-]{2,}(?:\s+[\p{L}'׳"״-]{2,}){0,2})\s*[.!🙂🐶🐾]*\s*$/u);
  if (!m || NOT_A_NAME.has(m[1])) return null;
  return { name: m[1], place: m[2].trim() };
}

/** The customer already said the city: answered a city question, or "<שם> מ<עיר>" (29b). Pure — tested. */
export function cityAlreadyGiven(rows: Array<{ role: string; text: string }>): boolean {
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.role === "user" && parseNamePlace(r.text)) return true;
    if ((r.role === "assistant" || r.role === "bot") && /(?:באיזו|איזו)\s+עיר/u.test(r.text)) {
      const next = rows.slice(i + 1).find((x) => x.role === "user");
      if (next && next.text.trim().length >= 2) return true;
    }
  }
  return false;
}

/** Context note for "באלו מקרני שומרון" (29b). */
export function namePlaceNote(text: string): string | null {
  const p = parseNamePlace(text);
  if (!p) return null;
  return `הלקוח ענה "${text.trim()}": "${p.name}" הוא השם (שם הכלב, אם שם הבעלים כבר ידוע או לא נאמר) והעיר היא "${p.place}". שמור ב-save_lead (dog_name / city) ואל תשאל שוב לא את השם ולא את העיר.`;
}

/** An attack / bite in what the customer said → no "מעולה" in the closing (29c). */
const SERIOUS_RE = /(?:תוקף|תוקפת|תקף|תקפה|מתקיף|מתקיפה|נשך|נשכה|נושך|נושכת|נשיכה|נשיכות|תקיפה|מתנפל|מתנפלת|פצע|פציעה|דימם|תפרים)/u;
export function isSeriousIncident(texts: string[]): boolean {
  // Ron 4976, 16/12: a puppy's play biting ("נשיכות מתוך משחק") is not a serious incident.
  return texts.some((t) => SERIOUS_RE.test(withoutPlayBiting(t)));
}

/** "מעולה ," / "אחלה ," / "יופי ," at the start of a line — dropped after an attack / bite (29c). */
export function dropCheerfulOpeners(text: string): string {
  return text
    .split("\n")
    .map((l) => l.replace(/^(\s*)(?:מעולה|אחלה|יופי|סבבה|מצוין|נהדר)\s*[,!.]?\s*(?:🙂|🙏)?\s*/u, "$1"))
    .join("\n");
}

/** Item 29d: "רק לוודא, השם הוא אור?" — the one confirmation of a name heard only in a voice note. */
export const NAME_CONFIRM_PREFIX = "רק לוודא, השם הוא ";

/**
 * The name the bot knows came only from a voice note (not typed, not the WhatsApp profile) and was
 * not confirmed → the first name to keep out of the address; null = the name may be used. Pure — tested.
 */
export function voiceOnlyName(opts: {
  name: string | null;
  typedTexts: string[];
  voiceTexts: string[];
  profileName?: string | null;
  priorBotTexts: string[];
}): string | null {
  const first = (opts.name ?? "").trim().split(/\s+/)[0];
  if (!first || first.length < 2) return null;
  const has = (t: string | null | undefined) => !!t && new RegExp(`(?:^|[^\\p{L}])${first.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}])`, "u").test(t);
  if (opts.typedTexts.some(has) || has(opts.profileName)) return null;
  if (!opts.voiceTexts.some(has)) return null;
  const asked = opts.priorBotTexts.some((t) => t.includes(`${NAME_CONFIRM_PREFIX}${first}`));
  if (asked && opts.typedTexts.some((t) => /^(?:כן|נכון|בדיוק|כ+ן|יס|yes)(?![\p{L}])/iu.test(t.trim()))) return null;
  return first;
}

/** Context note for a name heard only in a voice note (29d). */
export function voiceNameNote(first: string, priorBotTexts: string[]): string {
  const asked = priorBotTexts.some((t) => t.includes(NAME_CONFIRM_PREFIX));
  return asked
    ? `השם "${first}" נשמע רק בהודעה קולית ועוד לא אושר: לא פונים אל הלקוח בשם.`
    : `השם "${first}" נשמע רק בהודעה קולית (התמלול יכול לטעות): לא פונים אל הלקוח בשם. אם צריך, מאשרים פעם אחת בלבד: "${NAME_CONFIRM_PREFIX}${first}?"`;
}

/** "<שם> ," / ", <שם> ?" as an address → removed (29d); the confirmation question stays. Pure — tested. */
export function stripVocativeName(text: string, first: string | null): string {
  if (!first) return text;
  const n = first.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text
    .split("\n")
    .map((l) =>
      l.includes(NAME_CONFIRM_PREFIX)
        ? l
        : l
            .replace(new RegExp(`^(\\s*)(?:היי\\s+|שלום\\s+)?${n}\\s*,\\s*`, "u"), "$1")
            .replace(new RegExp(`\\s*,\\s*${n}(?=\\s*(?:[?!.🙂🙏]|$))`, "gu"), "")
    )
    .join("\n");
}

export function applyConversationGuards(reply: string, priorBotTexts: string[], ctx: GuardContext = {}): string {
  const userTexts = ctx.userTexts ?? [];
  let praiseLeft = Math.max(0, 1 - priorBotTexts.reduce((n, t) => n + countMirrorPraise(t), 0));
  const sent = sentLines(priorBotTexts);
  const telAviv = userTexts.some((t) => TEL_AVIV_RE.test(t));
  const priceAsked = userTexts.some((t) => PRICE_ASKED_RE.test(t));
  const linkSent = priorBotTexts.some((t) => GUIDE_LINK_RE.test(t));
  const firstReply = priorBotTexts.length === 0;

  // Item 44: practical — no empathy lines, no unasked tips, few emoji (a safety case is left as written).
  reply = practicalStyle(reply, { safety: ctx.safety, priorBotTexts });
  const lines = enforceSalesPolicy(trimRepeats(removeInventedFamiliarity(reply), priorBotTexts, userTexts, { priceAskedNow: ctx.priceAskedNow })).split("\n").map((raw) => {
    let line = raw.trim();
    if (!line) return raw;
    // 29e. never a compliment on the dog's name ("באלו , שם חזק").
    line = stripNamePraise(line);
    if (!line) return null;
    line = fixCityQuestion(line, telAviv);
    // 29b. never ask again what the customer already said.
    line = dropKnownQuestion(line, ctx.known ?? {});
    if (!line) return null;
    // a. a line the bot already sent in this conversation is not sent again.
    const n = normLine(line);
    if (n.length >= 6 && sent.has(n)) return null;
    if (SURNAME_QUESTION_RE.test(line) && /\?/.test(line)) return null;
    if (!priceAsked && PRICE_LINE_RE.test(line)) return null;
    if ((linkSent || firstReply) && (GUIDE_LINK_RE.test(line) || line === GUIDE_LINK_INTRO)) return null;
    const m = praiseMatch(line);
    if (!m) return line;
    if (praiseLeft > 0) {
      praiseLeft--;
      return line;
    }
    return line.slice(m[0].length).trim() || null;
  });
  const kept = lines.filter((l): l is string => l !== null);
  // f. a filler line only goes out when it is all there is.
  const real = kept.filter((l) => l.trim() && !isFillerLine(l));
  const out = real.length ? kept.filter((l) => !l.trim() || !isFillerLine(l)) : kept;
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

// ─── Item 35a: a caller who seems to be a child ─────────────────────────────────────────

const MINOR_SIGNS: RegExp[] = [
  // In / back from / after school — not "ליד בית הספר" (an address).
  /(?<![\p{L}])(?:(?:ו)?(?:ב|מ)(?:ה)?|אחרי\s+(?:ה)?|(?:ה)?)(?:בצפר|ביצפר|בי"ס|ביה"ס)(?![\p{L}])|(?<![\p{L}])(?:ו)?(?:ב|מ)(?:ה)?בית[\s-]?(?:ה)?ספר|אחרי\s+(?:ה)?בית[\s-]?(?:ה)?ספר|בית[\s-]?(?:ה)?ספר\s+שלי/u,
  /(?<![\p{L}])(?:ה)?הורים\s+(?:שלי\s+)?(?:ב|נמצאים\s+ב)עבודה/u,
  /(?<![\p{L}])(?:אמא|אבא)\s+(?:שלי\s+)?(?:ב|נמצא(?:ת)?\s+ב)עבודה/u,
  /(?:לדבר|אדבר|ידבר|לשאול|אשאל|לבדוק)\s+(?:עם\s+|את\s+)?(?:ה)?(?:הורים|אמא|אבא|האחים|אחים|אח|אחות)(?:\s+שלי)?(?![\p{L}])/u,
  /(?:ההורים|אמא|אבא)\s+(?:שלי\s+)?(?:לא\s+)?(?:מרשים|מרשה|מסכימים|מסכימה|מסכים|ירשו)/u,
  /(?<![\p{L}])(?:בכיתה|בכיתת|בחטיבה|בתיכון|המורה\s+שלי|ההפסקה|אחרי\s+בית\s+ספר)(?![\p{L}])/u,
  /(?<![\p{L}\d])אני\s+(?:בן|בת)\s+(?:[6-9]|1[0-7]|שש|שבע|שמונה|תשע|עשר|אחת\s+עשרה|אחד\s+עשרה|שתים\s+עשרה|שתיים\s+עשרה|שנים\s+עשר|שלוש\s+עשרה|ארבע\s+עשרה|חמש\s+עשרה|שש\s+עשרה|שבע\s+עשרה)(?![\p{L}\d])/u,
];

/** Customer messages that suggest a minor ("בבית ספר", "ההורים בעבודה", "לדבר עם האחים"). Pure — tested. */
export function seemsMinor(userTexts: string[]): boolean {
  return userTexts.some((t) => MINOR_SIGNS.some((re) => re.test(t)));
}

export const MINOR_NOTE =
  "נראה שהפונה קטין (בית ספר / ההורים / האחים). ממשיכים בנימוס ועונים על שאלות, אבל לא אוספים עוד פרטים אישיים ולא שולחים לסגירה. אם עוד לא נאמר, אומרים פעם אחת (במילים האלה): \"כדי שנוכל להתקדם, הכי טוב שאחד ההורים ידבר עם הנציגה. אפשר להשאיר פה מספר של הורה, או שהנציגה תתקשר למספר הזה ותבקש לדבר עם הורה\". save_lead עם caller_seems_minor=true.";

// ─── Item 35c: fewer repeats ────────────────────────────────────────────────────────────

/** Characteristic phrases — at most once per conversation. */
const STOCK_PHRASES: RegExp[] = [
  /ש?שומעים\s+על(?:יו|יה|יהם|\s+זה)\s+הרבה/u,
  /(?:זה\s+)?נשמע\s+(?:מאוד\s+)?מוכר/u,
  /(?:זה\s+)?(?:קורה|נפוץ)\s+(?:מאוד\s+|ממש\s+)?הרבה(?:\s+בגיל\s+הזה)?/u,
  /(?:זה\s+)?(?:מאוד\s+)?נפוץ\s+בגיל\s+הזה/u,
  /(?:משהו|דבר)\s+ש(?:אנחנו\s+)?רואים\s+הרבה/u,
];
/** "ולא נקמה" — an explanation the customer did not raise. */
const UNASKED_REVENGE_RE = /\s*,?\s*(?:ו)?(?:זה\s+)?לא\s+(?:מתוך\s+|בגלל\s+|של\s+)?(?:נקמה|נקמנות|להתנקם|כדי\s+להתנקם)(?![\p{L}])/gu;
const REVENGE_RE = /נקמ|מתנקם|להתנקם|נוקם/u;
/** Money in a line: "350 ₪", "300 ש״ח", "שקלים". */
const MONEY_RE = /₪|(?<![\p{L}])ש["״']?ח(?![\p{L}])|שקל/u;
/**
 * Item 41 (Yafit, 29/10): this line pointed at prices that were never written ("אבל איפה כתבת?").
 * Kept only so old tests / transcripts read; it is never added to a reply any more.
 */
export const PRICE_REPEAT_LINE = "המחירים שכתבתי למעלה בתוקף, ואת המחיר הכולל קובעים באבחון";

// ─── Item 38 (Or, 26/10): a price question always gets a number ───────────────────────

// 3939, 7/12: "לעלות על רהיטים" (to climb) read as "עלות" → an unasked price. "לעלות" counts only after "כמה".
const PRICE_QUESTION_RE = /כמה\s+(?:זה\s+|זה\s+הכל\s+|הכל\s+|בערך\s+)?(?:עולה|עולים|יעלה|תעלה|יעלו|עלה)|כמה\s+(?:\S+\s+){0,3}לעלות|(?<![\p{L}])(?:(?:ה|ו|ב|ל)?(?:מחיר|מחירים|מחירון|תמחור)|(?:ה|ו|ב)?(?:עלות|עלויות))(?![\p{L}])|price|cost|how\s+much|fees?|rates?|prix|tarif|combien|co[uû]te?|цен|стоим|сколько|سعر|أسعار|اسعار|تكلفة|بكم/iu;

/** The customer asked what it costs ("כמה זה עולה", "פרטים ועלויות", "מה המחיר"). Pure. */
export function asksPrice(text: string): boolean {
  return PRICE_QUESTION_RE.test(text.replace(/\s+/g, " "));
}

/** The bot already wrote a price in this conversation. */
export function pricesAlreadySent(priorBotTexts: string[]): boolean {
  return priorBotTexts.some((t) => MONEY_RE.test(t));
}

/** Context note for a price question before any price was sent (Gil, 26/10: asked "פרטים ועלויות", got no number). */
export const PRICE_QUESTION_NOTE =
  "הלקוח שאל עכשיו על מחיר ועוד לא קיבל מחיר בשיחה. בתשובה הזו חייב להופיע מספר: שיחת ייעוץ בטלפון בחינם, ואבחון בבית 350 ₪ שמתקזז אם ממשיכים לאילוף אינטנסיבי, ואז האבחון בעצם בחינם (גם לגור). אילוף אינטנסיבי ואילוף בתנאי פנסיון: לפי אבחון. פנסיון רגיל (בלי אילוף): בערך 120 עד 140 ₪ ליום, תלוי במקום, והנציגה תחזור עם מחירים מסודרים. מחיר כולל או מחיר לאינטנסיבי לא נותנים: את זה קובעים באבחון והנציגה תפרט בטלפון. אחר כך ממשיכים בשיחה כרגיל.";

const sentencesOf = (line: string): string[] => line.split(/(?<=[.!?])\s+/u).filter((x) => x.trim());

/**
 * Item 35c, per reply line: a stock phrase already used in this conversation is dropped (its
 * sentence), "ולא נקמה" unless the customer raised it, and money sentences after prices were
 * already sent and not asked again (dropped — item 41: never "כתבתי למעלה"). Pure — tested.
 */
export function trimRepeats(reply: string, priorBotTexts: string[], userTexts: string[] = [], opts: { priceAskedNow?: boolean } = {}): string {
  const prior = priorBotTexts.join("\n");
  const usedStock = STOCK_PHRASES.filter((re) => re.test(prior));
  const usedInReply = new Set<RegExp>();
  const pricesSent = priorBotTexts.some((t) => MONEY_RE.test(t));
  const revengeRaised = userTexts.some((t) => REVENGE_RE.test(t));
  const out = reply.split("\n").map((raw) => {
    if (!raw.trim() || /https?:\/\//.test(raw)) return raw;
    let line = revengeRaised ? raw : raw.replace(UNASKED_REVENGE_RE, "");
    const kept: string[] = [];
    for (const sentence of sentencesOf(line)) {
      const stock = STOCK_PHRASES.filter((re) => re.test(sentence));
      if (stock.some((re) => usedStock.includes(re) || usedInReply.has(re))) {
        // A short clause ("…, זה נשמע מוכר בגיל הזה 🐾") → only that clause goes; otherwise the sentence.
        const trimmed = sentence.replace(new RegExp(`\\s*,?\\s*(?:ו)?(?:זה\\s+)?(?:משהו\\s+|דבר\\s+)?(?:${stock.map((r) => r.source).join("|")})[^,.!?]*`, "u"), "").trim();
        if (trimmed.replace(/[^\p{L}\p{N}]/gu, "").length >= 8) kept.push(trimmed);
        continue;
      }
      stock.forEach((re) => usedInReply.add(re));
      // Item 41: prices the customer did not ask for again → the repeated money sentence goes, silently
      // (never "כתבתי למעלה"). Asked now → the numbers always stay.
      if (pricesSent && !opts.priceAskedNow && MONEY_RE.test(sentence)) {
        // Item 42 (Hanna, 5/11: "Here are the prices I can give you:" + nothing) — its intro goes too.
        if (kept.length && /:\s*$/u.test(kept[kept.length - 1])) kept.pop();
        continue;
      }
      kept.push(sentence);
    }
    line = kept.join(" ").replace(/\.$/u, "").trim();
    return line || null;
  });
  // An intro line ("המחירים בקצרה:") whose list was dropped goes too (item 42).
  const dangling = (l: string | null, i: number) => l !== null && /:\s*$/u.test(l) && (i + 1 >= out.length || out[i + 1] === null || !out[i + 1]?.trim());
  const cleaned = out.map((l, i) => {
    if (!dangling(l, i)) return l;
    const rest = sentencesOf(l as string).filter((x) => !/:\s*$/u.test(x)).join(" ").replace(/\.$/u, "").trim();
    return rest || null;
  });
  return cleaned.filter((l): l is string => l !== null).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

// ─── Item 37: Or's sales rules from 33 real PayCall calls ───────────────────────────────

export const PUPPY_START_LINE = "מתחילים במפגש אבחון וקבלת כלים לחינוך גורים: כלוב, נשיכות, צרכים וסדר יום, ומשם מחליטים איך ממשיכים";
export const OLD_DOG_LINE = "עובדים עם כלבים בכל הגילאים, הקצב פשוט שונה";

export type PolicyIssueKind = "service_price" | "promise" | "puppy_too_early" | "too_late" | "own_boarding" | "payment" | "baby_promise";

// 350 ₪ = the diagnosis, offset when they continue to intensive — never an intensive / boarding
// price ("אם ממשיכים לאינטנסיבי, ה-350 ₪ מתקזזים" is fine, Or 26/10). Other amounts stay blocked.
const MONEY = "(?<![\\d,.])(?!350(?![\\d,.]))\\d[\\d,.]*\\s*(?:₪|ש[\"״]?ח|שקל)";
const POLICY_RULES: Array<{ kind: PolicyIssueKind; re: RegExp }> = [
  // a number in ₪ right next to intensive / boarding ("אינטנסיבי עולה 6,000 ₪", "יום פנסיון 150 ₪")
  { kind: "service_price", re: new RegExp(`(?:אינטנסיב|פנסיון)[^.?!\\n₪]{0,25}?${MONEY}|${MONEY}\\s*(?:ל|על|ב)?(?:ה)?(?:אילוף\\s+)?(?:ה)?(?:אינטנסיב|פנסיון)`, "u") },
  { kind: "promise", re: /תוצאות?\s+מובטח|מבטיח(?:ים)?\s+(?:לך\s+)?(?:תוצאה|הצלחה|שהכלב|שהיא|שהוא)|החזר\s+כספי|(?:הכסף|כסף)\s+בחזרה|מאולף\s+לכל|100\s*%|נפתור\s+כל|אחריות\s+מלאה/u },
  // Item 43 (Michelle 6/11, a 1.5-year-old dog): only "too early" for TRAINING / a puppy's age —
  // "עוד מוקדם לדעת אם העיקור השפיע" is not a policy issue.
  { kind: "puppy_too_early", re: /(?:עוד\s+מוקדם|מוקדם\s+מדי)\s+(?:\S+\s+)?(?:ל|בשביל\s+|כדי\s+ל)?(?:התחיל|להתחיל|אלף|לאלף|אילוף|ללמד|לעבוד\s+עם|חינוך)|(?:גור|גורה|גורים|בגיל\s+(?:הזה|כזה)|שבועות|חודשיים)[^.?!\n]{0,40}(?:עוד\s+מוקדם|מוקדם\s+מדי)|(?:עוד\s+מוקדם|מוקדם\s+מדי)[^.?!\n]{0,40}(?:גור|גורה|בגיל\s+(?:הזה|כזה))|(?:לחכות|תחכו|נחכה|שווה\s+לחכות|כדאי\s+לחכות)\s+(?:עד\s+|ל)?(?:גיל\s+)?(?:4|ארבעה)\s+חודשים/u },
  { kind: "too_late", re: /מאוחר\s+מדי|כבר\s+מאוחר/u },
  { kind: "own_boarding", re: /פנסיון\s+(?:ה)?שלנו|פנסיון[^.?!\n]{0,15}אצלנו|(?:יש\s+לנו|אצלנו\s+(?:ב)?(?:ה)?|אלינו\s+ל(?:ה)?)\s*פנסיון|המתקן\s+שלנו/u },
  { kind: "payment", re: /(?:אשלח|שולח|שולחת|הנה)\s+(?:לך\s+)?(?:את\s+)?(?:ה)?קישור\s+(?:ל)?תשלום|https?:\/\/(?![^\s]*all-dog\.co\.il)\S+/u },
  { kind: "baby_promise", re: /(?:יוכל|תוכל|יהיה\s+אפשר|אפשר\s+יהיה)[^.?!\n]{0,30}(?:ליד|עם)\s+(?:ה)?תינוק/u },
];

/** Which of Or's rules a bot text breaks (tests + simulator). Pure. */
export function findPolicyIssues(text: string): PolicyIssueKind[] {
  // Item 42 (Or, 6/11): the plain-boarding range "120 עד 140 ₪ ליום" is allowed.
  const t = text.replace(BOARDING_RANGE_RE, " ");
  return POLICY_RULES.filter((r) => r.re.test(t)).map((r) => r.kind);
}

/** "120 עד 140 ₪ ליום", "120-140 ש״ח", "120 to 140 ₪ a day". */
export const BOARDING_RANGE_RE = /120\s*(?:₪\s*)?(?:עד|-|–|to|до|à|إلى)\s*140\s*(?:₪|ש["״']?ח|שקל(?:ים)?|ILS|NIS)?(?:\s*(?:ליום|ללילה|a\s+day|per\s+day|в\s+день|par\s+jour|لليوم))?/giu;

/**
 * Applied to every reply (inside applyConversationGuards): a sentence that breaks a rule is
 * dropped — except "עוד מוקדם" (→ PUPPY_START_LINE) and "מאוחר מדי" (→ OLD_DOG_LINE), each once.
 */
export function enforceSalesPolicy(reply: string): string {
  const used = new Set<string>();
  const out = reply.split("\n").map((raw) => {
    if (!raw.trim()) return raw;
    const kept: string[] = [];
    for (const sentence of sentencesOf(raw)) {
      const kinds = findPolicyIssues(sentence);
      if (!kinds.length) {
        kept.push(sentence);
        continue;
      }
      const swap = kinds.includes("puppy_too_early") ? PUPPY_START_LINE : kinds.includes("too_late") ? OLD_DOG_LINE : null;
      if (swap && !used.has(swap) && kinds.every((k) => k === "puppy_too_early" || k === "too_late")) {
        used.add(swap);
        kept.push(`${swap}.`); // a sentence of its own ("…ממשיכים. חשוב לכם…", item 43)
      }
    }
    // The swapped line ends its sentence with "." only when more follows on the line.
    const joined = kept.join(" ").trim();
    const line = [...used].some((x) => joined.endsWith(`${x}.`)) ? joined.slice(0, -1) : joined;
    return line || null;
  });
  return out.filter((l): l is string => l !== null).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

// ─── Urgency (Or's test 24/10 12:58: "דחוף" / "בהקדם" / "השכנים מתלוננים") ─────────────

const URGENCY_RULES: Array<[RegExp, string]> = [
  [/השכנים\s+(?:כבר\s+)?(?:מתלוננים|התלוננו|מאיימים|איימו)|תלונ(?:ה|ות)\s+(?:של|מ)?(?:ה)?שכנים|ועד\s+הבית|תלונה\s+(?:ל|ב)?(?:ה)?עירייה|פיקוח\s+(?:ה)?עירוני/u, "השכנים מתלוננים"],
  [/(?:נאלץ|נאלצים|נצטרך|נאלצת|שוקלים|חושבים)\s+(?:ל)?(?:מסור|למסור|לוותר\s+עליו|לוותר\s+עליה|להחזיר\s+(?:אותו|אותה))/u, "שוקלים למסור את הכלב"],
  [/דחוף|בדחיפות/u, "הלקוח כתב שזה דחוף"],
  [/בהקדם|כמה\s+שיותר\s+מהר|מהר\s+ככל\s+ה?אפשר|אין\s+לנו\s+זמן|אין\s+לי\s+זמן|עוד\s+היום|ASAP/iu, "הלקוח ביקש בהקדם"],
];

/**
 * The customer says it is urgent → why (Hebrew, for the lead note), else null.
 * "לא דחוף" / "לא בוער" do not count.
 */
export function urgencyReason(text: string): string | null {
  const t = text.replace(/\s+/g, " ");
  if (/לא\s+(?:כל\s+כך\s+|ממש\s+)?(?:דחוף|בוער)/u.test(t) && !URGENCY_RULES.slice(0, 2).some(([re]) => re.test(t))) return null;
  for (const [re, reason] of URGENCY_RULES) if (re.test(t)) return reason;
  return null;
}

export const URGENT_NOTE_PREFIX = "[וואטסאפ · בוט] ⚠ דחוף";

// ─── Conversation sessions (Or, item 30c) ─────────────────────────────────────

/**
 * A new conversation starts after this much silence: the customer comes back (maybe about another
 * dog) → its own journal line, the bot collects again, and the lead gets the latest details.
 */
export const SESSION_GAP_MS = 12 * 60 * 60 * 1000;

/** The messages of the current conversation (after the last gap of SESSION_GAP_MS). Pure — tested. */
export function currentSession<T extends { createdAt: Date }>(rows: T[], gapMs = SESSION_GAP_MS): T[] {
  let start = 0;
  for (let i = 1; i < rows.length; i++) {
    if (rows[i].createdAt.getTime() - rows[i - 1].createdAt.getTime() >= gapMs) start = i;
  }
  return rows.slice(start);
}

/** The customer is back after a long silence → a new conversation (new journal line). */
export function startsNewSession(lastInboundAt: Date | null | undefined, now: Date, gapMs = SESSION_GAP_MS): boolean {
  return !!lastInboundAt && now.getTime() - lastInboundAt.getTime() >= gapMs;
}
