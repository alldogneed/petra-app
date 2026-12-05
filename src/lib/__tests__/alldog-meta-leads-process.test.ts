/**
 * AllDog — Meta Lead Ads processing rules (Or, 4.12.2026): consent, late (Meta time → processing),
 * test leads, merge, attribution, {{2}} table, claimability, delivery-status parsing.
 */
jest.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@/lib/rate-limit", () => ({ claimOnce: jest.fn(), releaseClaim: jest.fn() }));

import {
  META_FIRST_TEMPLATES,
  META_PROCESS_MAX_ATTEMPTS,
  META_STALE_PROCESSING_MS,
  decideMetaLead,
  isClaimable,
  metaAttribution,
  metaFirstSteps,
  metaJournalText,
  metaLeadContextNote,
  metaFirstName,
  metaLeadName,
  metaSkipJournal,
  nextTemplateAfter,
  problemTemplateText,
  type MetaDecisionInput,
} from "@/lib/alldog/meta-leads/process-rules";
import { failedStatuses } from "@/lib/alldog/meta-leads/first-message";

const now = new Date("2026-12-05T10:00:00Z");
const base: MetaDecisionInput = {
  isTest: false,
  testPhone: false,
  mobile: "0541234567",
  consentGiven: true,
  sourceCreatedAt: new Date(now.getTime() - 60_000),
  processedAt: now,
  existingCustomerId: null,
  hasActiveLead: false,
  waEnabled: true,
};

describe("{{2}} table (Or, 4.12)", () => {
  it.each([
    ["משיכה_ברצועה", "המשיכה ברצועה"],
    ["נביחות", "הנביחות"],
    ["קושי_להישאר_לבד", "הקושי של הכלב להישאר לבד"],
    ["גור_חדש", "הגור החדש"],
    ["משיכה ברצועה", "המשיכה ברצועה"],
  ])("%s → %s", (answer, text) => expect(problemTemplateText(answer)).toBe(text));

  it.each([["תוקפנות_כלפי_כלבים_או_אנשים"], ["הרס_או_צרכים_בבית"], ["אחר"], [""], [null], ["משהו חדש"]])("%s → basic", (answer) =>
    expect(problemTemplateText(answer)).toBeNull());

  it("full sentence as the customer reads it", () => {
    const [full, basic] = metaFirstSteps("דנה", "משיכה ברצועה");
    expect(full.name).toBe("meta_lead_first_contact");
    expect(full.text).toBe("היי דנה , כאן AllDog 🙂 קיבלנו את הפרטים שהשארתם בטופס לגבי המשיכה ברצועה. כדי להתאים לכם את השיחה עם הצוות , בן כמה הכלב ואיזה גזע ?");
    expect(basic.name).toBe("meta_lead_first_contact_basic");
    expect(basic.params).toEqual([]);
  });

  it("aggression / no name → basic only", () => {
    expect(metaFirstSteps("דנה", "תוקפנות כלפי כלבים או אנשים").map((s) => s.name)).toEqual(["meta_lead_first_contact_basic"]);
    expect(metaFirstSteps(null, "נביחות").map((s) => s.name)).toEqual(["meta_lead_first_contact_basic"]);
  });

  it("delivery fallback: full → basic, basic → nothing", () => {
    expect(nextTemplateAfter(META_FIRST_TEMPLATES.full.name)?.name).toBe(META_FIRST_TEMPLATES.basic.name);
    expect(nextTemplateAfter(META_FIRST_TEMPLATES.basic.name)).toBeNull();
  });
});

describe("decideMetaLead", () => {
  it("new lead, on time, consent → create + message, no task", () => {
    expect(decideMetaLead(base)).toEqual({ action: "create", test: false, late: false, noWaReason: null, task: null });
  });

  it("no consent (false or missing) → no message, task", () => {
    for (const consentGiven of [false, null]) {
      const d = decideMetaLead({ ...base, consentGiven });
      expect(d.noWaReason).toBe("no_consent");
      expect(d.task?.title).toContain("לא סומנה הסכמה");
    }
  });

  it("late = Meta created_time → processing > 30 min; unknown time = late", () => {
    expect(decideMetaLead({ ...base, sourceCreatedAt: new Date(now.getTime() - 31 * 60_000) }).noWaReason).toBe("late");
    expect(decideMetaLead({ ...base, sourceCreatedAt: new Date(now.getTime() - 29 * 60_000) }).late).toBe(false);
    const d = decideMetaLead({ ...base, sourceCreatedAt: null });
    expect(d.late).toBe(true);
    expect(d.task?.title).toContain("נקלט באיחור");
    expect(d.task?.priority).toBe("URGENT");
  });

  it("not an Israeli mobile → no WhatsApp, task", () => {
    const d = decideMetaLead({ ...base, mobile: null });
    expect(d.noWaReason).toBe("no_mobile");
    expect(d.task).not.toBeNull();
  });

  it("existing customer → linked lead, no bot, task", () => {
    const d = decideMetaLead({ ...base, existingCustomerId: "c1" });
    expect(d.action).toBe("create");
    expect(d.noWaReason).toBe("existing_customer");
    expect(d.task?.title).toContain("לקוח קיים");
  });

  it("active lead → merge; message allowed (send-time checks decide), never a task", () => {
    const d = decideMetaLead({ ...base, hasActiveLead: true });
    expect(d.action).toBe("merge");
    expect(d.noWaReason).toBeNull();
    // An existing customer never gets the bot, merged or not.
    const c = decideMetaLead({ ...base, hasActiveLead: true, existingCustomerId: "c1" });
    expect(c.noWaReason).toBe("existing_customer");
    expect(c.task).toBeNull();
  });

  it("re-filled form on an active lead: late / no consent / no mobile → task, unless a rep handles it", () => {
    for (const over of [{ sourceCreatedAt: null }, { consentGiven: false }, { mobile: null }]) {
      const d = decideMetaLead({ ...base, hasActiveLead: true, ...over });
      expect(d.action).toBe("merge");
      expect(d.task?.title).toContain("מילא שוב טופס במטה");
      expect(decideMetaLead({ ...base, hasActiveLead: true, repHandling: true, ...over }).task).toBeNull();
      expect(decideMetaLead({ ...base, hasActiveLead: true, testPhone: true, ...over }).task).toBeNull();
    }
    expect(decideMetaLead({ ...base, hasActiveLead: true, waEnabled: false }).task).toBeNull();
  });

  it("WhatsApp flag off → lead + task, no message", () => {
    const d = decideMetaLead({ ...base, waEnabled: false });
    expect(d.noWaReason).toBe("wa_disabled");
    expect(d.task?.priority).toBe("URGENT");
  });

  it("test lead with a listed phone → message, no task", () => {
    const d = decideMetaLead({ ...base, isTest: true, testPhone: true });
    expect(d.test).toBe(true);
    expect(d.noWaReason).toBeNull();
    expect(d.task).toBeNull();
  });

  it("Meta dummy test lead (phone not listed) → no message, no task", () => {
    const d = decideMetaLead({ ...base, isTest: true, testPhone: false });
    expect(d.noWaReason).toBe("test_not_listed");
    expect(d.task).toBeNull();
  });

  it("test lead late / no consent → still no task", () => {
    expect(decideMetaLead({ ...base, testPhone: true, sourceCreatedAt: null }).task).toBeNull();
    expect(decideMetaLead({ ...base, testPhone: true, consentGiven: false }).task).toBeNull();
  });

  it("listed test phone that is not a mobile → no message", () => {
    expect(decideMetaLead({ ...base, testPhone: true, mobile: null }).noWaReason).toBe("no_mobile");
  });
});

describe("attribution", () => {
  it("paid only when not organic", () => {
    expect(metaAttribution(false, "123").trafficSource).toBe("paid");
    expect(metaAttribution(false, "123").campaign).toBe("123");
    expect(metaAttribution(true, "123")).toMatchObject({ trafficSource: "social", campaign: null });
    expect(metaAttribution(null, null).trafficSource).toBe("unknown");
  });
});

describe("names, journal, bot context", () => {
  it("test leads are prefixed, missing names get a placeholder", () => {
    expect(metaLeadName("בדיקה פטרה", true)).toBe("(בדיקה) בדיקה פטרה");
    expect(metaLeadName(null, false)).toBe("ליד ממטה");
    expect(metaLeadName("ד", false)).toBe("ליד ממטה");
  });

  it("journal carries the answers, out-of-area, late and why no message", () => {
    const t = metaJournalText({ area: "אזור אחר", problem: "נביחות", startTimeframe: "בחודש הקרוב" }, { at: now, late: true, noWaReason: "late", test: false });
    expect(t).toContain("[מטה · טופס]");
    expect(t).toContain("אזור: אזור אחר");
    expect(t).toContain("לבדיקת אזור");
    expect(t).toContain("נקלט באיחור");
    const t2 = metaJournalText({ area: "השרון", problem: null, startTimeframe: null }, { at: now, late: false, noWaReason: "no_consent", test: false });
    expect(t2).toContain("לא נשלח וואטסאפ אוטומטי: לא סומנה הסכמה בטופס");
  });

  it("bot context includes the problem even when the basic template went out", () => {
    const note = metaLeadContextNote({ name: "דנה", area: "אזור אחר", problem: "תוקפנות כלפי כלבים או אנשים", startTimeframe: null });
    expect(note).toContain("תוקפנות כלפי כלבים או אנשים");
    expect(note).toContain("באיזו עיר");
    expect(note).toContain("אל תשאל על אלה שוב");
  });
});

describe("isClaimable (atomic claim + retries)", () => {
  const fresh = new Date(now.getTime() - 1000);
  const stale = new Date(now.getTime() - META_STALE_PROCESSING_MS - 1000);
  it("received → yes; created / merged / skipped → never", () => {
    expect(isClaimable({ status: "received", attempts: 0, updatedAt: fresh }, now)).toBe(true);
    for (const status of ["created", "merged", "skipped"]) expect(isClaimable({ status, attempts: 0, updatedAt: stale }, now)).toBe(false);
  });
  it("failed → retried up to 3 attempts", () => {
    expect(isClaimable({ status: "failed", attempts: META_PROCESS_MAX_ATTEMPTS - 1, updatedAt: fresh }, now)).toBe(true);
    expect(isClaimable({ status: "failed", attempts: META_PROCESS_MAX_ATTEMPTS, updatedAt: fresh }, now)).toBe(false);
  });
  it("processing → only when stuck (crashed run)", () => {
    expect(isClaimable({ status: "processing", attempts: 1, updatedAt: fresh }, now)).toBe(false);
    expect(isClaimable({ status: "processing", attempts: 1, updatedAt: stale }, now)).toBe(true);
  });
});

describe("failedStatuses (AllDog webhook)", () => {
  it("only failed statuses of our number", () => {
    const body = {
      entry: [
        {
          changes: [
            { value: { metadata: { phone_number_id: "P1" }, statuses: [{ id: "w1", status: "failed", errors: [{ code: 131026 }] }, { id: "w2", status: "delivered" }] } },
            { value: { metadata: { phone_number_id: "OTHER" }, statuses: [{ id: "w3", status: "failed" }] } },
          ],
        },
      ],
    };
    expect(failedStatuses(body, "P1").map((s) => s.id)).toEqual(["w1"]);
    expect(failedStatuses(null, "P1")).toEqual([]);
  });
});

describe("skip journal (Or, 4.12)", () => {
  it("Hebrew reason, unknown reasons kept", () => {
    expect(metaSkipJournal("customer_wrote")).toBe("[מטה · טופס] לא נשלחה הודעת וואטסאפ אוטומטית: הלקוח כבר כתב לבוט בעצמו");
    expect(metaSkipJournal("weird")).toContain("weird");
  });
});

describe("Or 5.12: bad phone, name cleaning, {{1}}", () => {
  it("bad phone → no message + task, before no_mobile", () => {
    const d = decideMetaLead({ ...base, mobile: null, badPhone: true });
    expect(d.noWaReason).toBe("bad_phone");
    expect(d.task?.title).toBe("ליד ממטה — טלפון לא תקין או לא ישראלי, לחזור ידנית");
    expect(decideMetaLead({ ...base, mobile: null, badPhone: true, isTest: true, testPhone: true }).task).toBeNull();
  });
  it("journal keeps the number as typed", () => {
    const t = metaJournalText({ area: null, problem: null, startTimeframe: null }, { at: now, late: false, noWaReason: "bad_phone", test: false, rawPhone: "+44 7911" });
    expect(t).toContain("טלפון כפי שהוקלד בטופס: +44 7911");
  });
  it("lead name is sanitized before the length check", () => {
    expect(metaLeadName("[]", false)).toBe("ליד ממטה");
    expect(metaLeadName("<b>דנה</b>", false)).toBe("דנה");
    expect(metaLeadName("[דנה]", true)).toBe("(בדיקה) דנה");
  });
  it.each([
    ['ד"ר יעל כהן', "יעל"],
    ["ד״ר יעל", "יעל"],
    ["Dr. Dana", "Dana"],
    ["הרב משה", "משה"],
    ['עו"ד דנה לוי', "דנה"],
    ["גב' רותי", "רותי"],
    ["🐶 דנה", "דנה"],
    ["[דנה]", "דנה"],
    ["בן-דוד שמעון", "בן-דוד"],
    ["אור'לי", "אור'לי"],
    ["דנה123", null],
    ["123 דנה", null],
    ["ד", null],
    ["אבגדהוזחטיכלמנסע", null],
    ["Dana", "Dana"],
    ["", null],
    [null, null],
    ["ליד", null],
    ["🐶", null],
  ])("metaFirstName(%s) → %s", (name, first) => expect(metaFirstName(name as string | null)).toBe(first));
});

