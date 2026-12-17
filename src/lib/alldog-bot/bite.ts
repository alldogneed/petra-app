/**
 * AllDog WhatsApp bot — puppy play biting is not a bite on a person (Ron 4976, 16/12).
 *
 * "נשיכות מתוך משחק, הרס של רהיטים, קפיצות על אנשים" was read as a human bite: the bite word and
 * "אנשים" (from the next item of the list) were close enough. The conversation became a safety case,
 * the first reply lost its question and only "היי, כאן צוות AllDog" went out.
 *
 * A bite word that is described as play / teething / a puppy's ("נשיכות מתוך משחק", "נושך במשחק",
 * "נשיכות גורים") is taken out before the bite checks — unless a person or an injury follows it in
 * the same clause ("נושך במשחק את הילד ביד" stays a bite). Pure, no imports — tested.
 */
const PLAY_BITE_RE =
  /(?:נשיכות|נשיכה|נושך|נושכת|נושכים|נשך|נשכה)\s+(?:(?:מתוך|תוך\s+כדי|בזמן|של|ב|כש|מ)\s*)?(?:ה)?(?:משחקים|משחק|גורים|גור|התרגשות|שיניים|החלפת\s+שיניים)(?![^,.;!?\n–]{0,30}(?:ילד|ילדה|תינוק|תינוקת|פעוט|ביד|ברגל|בפנים|דם|פצע|תפרים|אותי|אותנו))/gu;

/** The text with play / puppy biting phrases removed (everything else as it was). */
export function withoutPlayBiting(text: string): string {
  return text.replace(PLAY_BITE_RE, " ");
}
