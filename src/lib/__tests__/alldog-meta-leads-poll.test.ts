/**
 * AllDog — Meta Lead Ads polling: form answers (real keys from stage A), test / late rules,
 * Graph URL + paging + error classes, the 48h watchdog rule.
 */
jest.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@/lib/rate-limit", () => ({ claimOnce: jest.fn(), releaseClaim: jest.fn() }));

import {
  isDummyTestLead,
  isLateCapture,
  isOutOfArea,
  isTestPhone,
  parseMetaAnswers,
  parseMetaTime,
  phoneKey,
  problemForTemplate,
  readable,
} from "@/lib/alldog/meta-leads/fields";
import {
  GraphError,
  buildLeadsUrl,
  classifyGraphError,
  computeSince,
  fetchAllLeads,
  shouldAlertNoLeads,
  stripAccessToken,
  summarizeRunIds,
  RUN_IDS_LIMIT,
  tokenExpiryProblem,
  toIntakeRow,
} from "@/lib/alldog/meta-leads/poll";

/** The stage A test lead, exactly as Graph returned it (4.12.2026). */
const STAGE_A_TEST_LEAD = {
  id: "1274091158380271",
  created_time: "2026-12-04T13:30:47+0000",
  field_data: [
    { name: "באיזה_אזור_אתם_גרים?", values: ["<test lead: dummy data for באיזה_אזור_אתם_גרים?>"] },
    { name: "מה_הכי_מפריע_לכם_עם_הכלב?", values: ["<test lead: dummy data for מה_הכי_מפריע_לכם_עם_הכלב?>"] },
    { name: "מתי_תרצו_להתחיל?", values: ["<test lead: dummy data for מתי_תרצו_להתחיל?>"] },
    { name: "שם_מלא", values: ["<test lead: dummy data for שם_מלא>"] },
    { name: "מספר_טלפון", values: ["<test lead: dummy data for מספר_טלפון>"] },
  ],
  form_id: "1494054392686932",
  is_organic: true,
  custom_disclaimer_responses: [
    { checkbox_key: "אני_מאשר/ת_ש-alldog_יפנו_אליי_בוואטסאפ_ובטלפון_בנוגע_לפנייה_זו", is_checked: "1" },
  ],
};

const realLead = (over: Record<string, unknown> = {}) => ({
  id: "999",
  created_time: "2026-12-05T10:00:00+0000",
  field_data: [
    { name: "באיזה_אזור_אתם_גרים?", values: ["גוש_דן"] },
    { name: "מה_הכי_מפריע_לכם_עם_הכלב?", values: ["משיכה_ברצועה"] },
    { name: "מתי_תרצו_להתחיל?", values: ["בשבועיים_הקרובים"] },
    { name: "שם_מלא", values: ["דנה כהן"] },
    { name: "מספר_טלפון", values: ["+972541234567"] },
  ],
  custom_disclaimer_responses: [{ checkbox_key: "x", is_checked: "1" }],
  ...over,
});

describe("readable", () => {
  it.each([
    ["גוש_דן", "גוש דן"],
    ["משיכה_ברצועה", "משיכה ברצועה"],
    ["תוקפנות_כלפי_כלבים_או_אנשים", "תוקפנות כלפי כלבים או אנשים"],
    ["רק_מתעניינים_כרגע", "רק מתעניינים כרגע"],
    ["אזור_אחר", "אזור אחר"],
    ["גוש דן", "גוש דן"],
    ["מפתח_לא_מוכר_חדש", "מפתח לא מוכר חדש"],
  ])("%s → %s", (k, v) => expect(readable(k)).toBe(v));
  it("empty → null", () => expect(readable("  ")).toBeNull());
});

describe("problemForTemplate ({{2}})", () => {
  it("readable problem", () => expect(problemForTemplate("משיכה_ברצועה")).toBe("משיכה ברצועה"));
  it("אחר → הכלב", () => expect(problemForTemplate("אחר")).toBe("הכלב"));
  it("missing → הכלב", () => expect(problemForTemplate(null)).toBe("הכלב"));
});

describe("isOutOfArea", () => {
  it("אזור_אחר", () => expect(isOutOfArea("אזור_אחר")).toBe(true));
  it("השרון", () => expect(isOutOfArea("השרון")).toBe(false));
});

describe("parseMetaAnswers", () => {
  it("reads a real lead by the form's keys, readable", () => {
    expect(parseMetaAnswers(realLead().field_data, realLead().custom_disclaimer_responses)).toEqual({
      area: "גוש דן",
      problem: "משיכה ברצועה",
      startTimeframe: "בשבועיים הקרובים",
      fullName: "דנה כהן",
      phone: "+972541234567",
      consentGiven: true,
    });
  });
  it("dummy test values become null", () => {
    const a = parseMetaAnswers(STAGE_A_TEST_LEAD.field_data, STAGE_A_TEST_LEAD.custom_disclaimer_responses);
    expect([a.area, a.problem, a.fullName, a.phone]).toEqual([null, null, null, null]);
    expect(a.consentGiven).toBe(true);
  });
  it("unchecked consent → false; none → null", () => {
    expect(parseMetaAnswers([], [{ is_checked: "0" }]).consentGiven).toBe(false);
    expect(parseMetaAnswers([], undefined).consentGiven).toBeNull();
  });
});

describe("test leads", () => {
  it("the stage A lead is a dummy test lead", () => expect(isDummyTestLead(STAGE_A_TEST_LEAD.field_data)).toBe(true));
  it("a real lead is not", () => expect(isDummyTestLead(realLead().field_data)).toBe(false));
  it("phoneKey normalizes 0 / +972 / 00972", () => {
    expect(phoneKey("054-1234567")).toBe("972541234567");
    expect(phoneKey("+972 54 123 4567")).toBe("972541234567");
    expect(phoneKey("00972541234567")).toBe("972541234567");
    expect(phoneKey("123")).toBeNull();
  });
  it("ALLDOG_META_TEST_PHONES matches any format", () => {
    expect(isTestPhone("+972541234567", "050-0000000, 054-1234567")).toBe(true);
    expect(isTestPhone("+972541234567", "0500000000")).toBe(false);
    expect(isTestPhone("+972541234567", undefined)).toBe(false);
  });
});

describe("isLateCapture (measured at capture)", () => {
  const created = new Date("2026-12-04T21:00:00Z");
  it("captured after 1 min → on time (even at night)", () => expect(isLateCapture(created, new Date("2026-12-04T21:01:00Z"))).toBe(false));
  it("exactly 30 min → on time", () => expect(isLateCapture(created, new Date("2026-12-04T21:30:00Z"))).toBe(false));
  it("31 min → late", () => expect(isLateCapture(created, new Date("2026-12-04T21:31:00Z"))).toBe(true));
  it("unknown Meta time → late", () => expect(isLateCapture(null, new Date())).toBe(true));
});

describe("parseMetaTime", () => {
  it("reads +0000", () => expect(parseMetaTime("2026-12-04T13:30:47+0000")?.toISOString()).toBe("2026-12-04T13:30:47.000Z"));
  it("invalid → null", () => expect(parseMetaTime("nope")).toBeNull());
});

describe("toIntakeRow", () => {
  const ctx = { businessId: "B1", formId: "1494054392686932", status: "skipped" };
  it("stage A test lead → isTest, no ad ids, consent, Meta time", () => {
    const r = toIntakeRow(STAGE_A_TEST_LEAD, ctx)!;
    expect(r).toMatchObject({
      externalId: "1274091158380271", isTest: true, testPhone: false, adId: null, adsetId: null, campaignId: null,
      consentGiven: true, status: "skipped", formId: "1494054392686932",
    });
    expect(r.sourceCreatedAt?.toISOString()).toBe("2026-12-04T13:30:47.000Z");
  });
  it("real lead without ad ids still maps (organic / no ad-account access)", () => {
    const r = toIntakeRow(realLead(), ctx)!;
    expect(r).toMatchObject({ isTest: false, adId: null, campaignId: null });
    expect((r.answersJson.parsed as { area: string }).area).toBe("גוש דן");
  });
  it("keeps ad ids when Meta sends them", () => {
    expect(toIntakeRow(realLead({ ad_id: "A", adset_id: "S", campaign_id: "C" }), ctx)).toMatchObject({ adId: "A", adsetId: "S", campaignId: "C" });
  });
  it("test phone → isTest + testPhone", () => {
    expect(toIntakeRow(realLead(), { ...ctx, testPhones: "054-1234567" })).toMatchObject({ isTest: true, testPhone: true });
  });
  it("no id → null", () => expect(toIntakeRow({ created_time: "x" }, ctx)).toBeNull());
  it("page id from ALLDOG_META_PAGE_ID; absent → null", () => {
    expect(toIntakeRow(realLead(), { ...ctx, pageId: "843100185744141" })!.pageId).toBe("843100185744141");
    expect(toIntakeRow(realLead(), ctx)!.pageId).toBeNull();
  });
});

describe("since / url", () => {
  const now = new Date("2026-12-05T12:00:00Z");
  it("newest − 15 min", () => expect(computeSince(new Date("2026-12-05T11:00:00Z"), now).toISOString()).toBe("2026-12-05T10:45:00.000Z"));
  it("first run → 7 days back", () => expect(computeSince(null, now).toISOString()).toBe("2026-11-28T12:00:00.000Z"));
  it("recent success → rolling now − 24h, ignores newest", () =>
    expect(computeSince(new Date("2026-12-05T11:00:00Z"), now, true).toISOString()).toBe("2026-12-04T12:00:00.000Z"));
  it("rolling window moves with every run", () => {
    const a = computeSince(new Date("2026-12-05T11:00:00Z"), now, true);
    const b = computeSince(new Date("2026-12-05T11:00:00Z"), new Date(now.getTime() + 60_000), true);
    expect(b.getTime() - a.getTime()).toBe(60_000);
    expect(buildLeadsUrl({ formId: "1", version: "v23.0" }, a)).not.toBe(buildLeadsUrl({ formId: "1", version: "v23.0" }, b));
  });
  it("no success in 24h → back to newest − 15 min (outage catch-up, older than 24h)", () =>
    expect(computeSince(new Date("2026-12-01T09:00:00Z"), now, false).toISOString()).toBe("2026-12-01T08:45:00.000Z"));
  it("url asks for consent + ad fields", () => {
    const u = new URL(buildLeadsUrl({ formId: "F1", version: "v23.0" }, new Date()));
    expect(u.searchParams.get("fields")!.split(",")).toEqual(expect.arrayContaining(["custom_disclaimer_responses", "field_data", "ad_id", "campaign_id", "is_organic"]));
  });
  it("url has the time filter and no token", () => {
    const u = new URL(buildLeadsUrl({ formId: "F1", version: "v23.0" }, new Date("2026-12-04T13:00:00Z")));
    expect(u.pathname).toBe("/v23.0/F1/leads");
    expect(JSON.parse(u.searchParams.get("filtering")!)).toEqual([{ field: "time_created", operator: "GREATER_THAN", value: 1796389200 }]);
    expect(u.searchParams.has("access_token")).toBe(false);
  });
  it("stripAccessToken", () => expect(stripAccessToken("https://g.f.com/x?after=C&access_token=SECRET")).toBe("https://g.f.com/x?after=C"));
});

describe("classifyGraphError", () => {
  it.each([
    [400, 190, "auth"], [400, 102, "auth"], [403, 10, "auth"], [400, 200, "auth"], [400, 283, "auth"],
    [400, 4, "transient"], [400, 17, "transient"], [400, 613, "transient"], [500, undefined, "transient"],
    [400, 100, "other"],
  ])("%s / %s → %s", (status, code, kind) => expect(classifyGraphError(status as number, { code: code as number | undefined })).toBe(kind));
});

describe("classifyGraphError — 100/33 (pull without pages_manage_ads, 4.12)", () => {
  it("100 / 33 → auth (alert now)", () => expect(classifyGraphError(400, { code: 100, error_subcode: 33 })).toBe("auth"));
  it("100 without subcode 33 → other", () => expect(classifyGraphError(400, { code: 100, error_subcode: 2018 })).toBe("other"));
});

describe("tokenExpiryProblem (daily debug_token)", () => {
  const now = new Date("2026-12-05T12:00:00Z");
  const sec = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);
  it("never expires (0) → fine", () => expect(tokenExpiryProblem({ is_valid: true, expires_at: 0, data_access_expires_at: 0 }, now)).toBeNull());
  it("expires in 30 days → fine", () => expect(tokenExpiryProblem({ is_valid: true, expires_at: sec("2027-01-04T12:00:00Z") }, now)).toBeNull());
  it("expires in 5 days → warn", () => expect(tokenExpiryProblem({ is_valid: true, expires_at: sec("2026-12-10T12:00:00Z") }, now)).toContain("2026-12-10"));
  it("data access ending → warn", () => expect(tokenExpiryProblem({ is_valid: true, expires_at: 0, data_access_expires_at: sec("2026-12-08T00:00:00Z") }, now)).toContain("הגישה לנתונים"));
  it("invalid → warn", () => expect(tokenExpiryProblem({ is_valid: false }, now)).toContain("לא תקין"));
  it("no data → nothing", () => expect(tokenExpiryProblem(null, now)).toBeNull());
});

describe("fetchAllLeads", () => {
  const json = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
  it("follows paging.next, token only in the header", async () => {
    const calls: Array<{ url: string; auth: string }> = [];
    const fetchFn = jest.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, auth: (init.headers as Record<string, string>).Authorization });
      return calls.length === 1
        ? json(200, { data: [{ id: "1" }], paging: { next: "https://graph.facebook.com/v23.0/F/leads?after=C&access_token=LEAK" } })
        : json(200, { data: [{ id: "2" }] });
    });
    const leads = await fetchAllLeads("https://graph.facebook.com/v23.0/F/leads", "TOKEN", fetchFn as unknown as typeof fetch);
    expect(leads.map((l) => l.id)).toEqual(["1", "2"]);
    expect(calls[1].url).not.toContain("access_token");
    expect(calls.every((c) => c.auth === "Bearer TOKEN")).toBe(true);
  });
  it("cursors without next = one page (System User run, 4.12)", async () => {
    const fetchFn = jest.fn(async () => json(200, { data: [STAGE_A_TEST_LEAD], paging: { cursors: { before: "B", after: "A" } } }));
    const leads = await fetchAllLeads("u", "T", fetchFn as unknown as typeof fetch);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(leads).toHaveLength(1);
    const row = toIntakeRow(leads[0], { businessId: "B1", formId: "F", status: "skipped" })!;
    expect(row).toMatchObject({ adId: null, adsetId: null, campaignId: null, isTest: true, consentGiven: true });
    expect(row.answersJson.platform).toBeNull();
  });
  it("missing pages_manage_ads (100/33) → GraphError auth", async () => {
    const fetchFn = async () => json(400, { error: { code: 100, error_subcode: 33, message: "Unsupported get request." } });
    await expect(fetchAllLeads("u", "T", fetchFn as unknown as typeof fetch)).rejects.toMatchObject({ kind: "auth", code: 100 });
  });
  it("expired token → GraphError auth", async () => {
    const fetchFn = async () => json(400, { error: { code: 190, message: "Session has expired" } });
    await expect(fetchAllLeads("u", "T", fetchFn as unknown as typeof fetch)).rejects.toMatchObject({ kind: "auth", code: 190 });
  });
  it("network failure → transient", async () => {
    const fetchFn = async () => { throw new Error("ECONNRESET"); };
    const e = await fetchAllLeads("u", "T", fetchFn as unknown as typeof fetch).catch((x) => x);
    expect(e).toBeInstanceOf(GraphError);
    expect(e.kind).toBe("transient");
  });
});

describe("shouldAlertNoLeads (48h)", () => {
  const now = new Date("2026-12-10T12:00:00Z");
  it("real lead 47h ago → no", () => expect(shouldAlertNoLeads(new Date("2026-12-08T13:00:00Z"), null, now)).toBe(false));
  it("real lead 49h ago → yes", () => expect(shouldAlertNoLeads(new Date("2026-12-08T11:00:00Z"), null, now)).toBe(true));
  it("no real lead, first row 3 days ago → yes", () => expect(shouldAlertNoLeads(null, new Date("2026-12-07T12:00:00Z"), now)).toBe(true));
  it("nothing stored → cannot tell", () => expect(shouldAlertNoLeads(null, null, now)).toBe(false));
});

describe("summarizeRunIds (diagnosis, 4.12)", () => {
  const NEW_TEST_LEAD = {
    id: "1485344393532162",
    created_time: "2026-12-04T14:56:18+0000",
    field_data: [
      { name: "שם_מלא", values: ["בדיקה פטרה"] },
      { name: "מספר_טלפון", values: ["+972500000000"] },
    ],
  };

  it("returns id + created_time only, never name or phone", () => {
    const r = summarizeRunIds([NEW_TEST_LEAD], []);
    expect(r.ids).toEqual([{ id: "1485344393532162", createdTime: "2026-12-04T14:56:18+0000" }]);
    expect(r.newIds).toEqual(["1485344393532162"]);
    const json = JSON.stringify(r);
    expect(json).not.toContain("בדיקה");
    expect(json).not.toContain("972500000000");
  });

  it("an id already in LeadIntake is listed but not new", () => {
    const r = summarizeRunIds([STAGE_A_TEST_LEAD, NEW_TEST_LEAD], ["1274091158380271"]);
    expect(r.ids.map((x) => x.id)).toEqual(["1274091158380271", "1485344393532162"]);
    expect(r.newIds).toEqual(["1485344393532162"]);
  });

  it("only known ids → newIds empty (Meta re-sent what we have)", () => {
    expect(summarizeRunIds([STAGE_A_TEST_LEAD], ["1274091158380271"]).newIds).toEqual([]);
  });

  it("skips leads without id, missing created_time → null, capped", () => {
    expect(summarizeRunIds([{ created_time: "x" }, { id: "1" }], []).ids).toEqual([{ id: "1", createdTime: null }]);
    const many = Array.from({ length: RUN_IDS_LIMIT + 5 }, (_, i) => ({ id: String(i) }));
    const r = summarizeRunIds(many, []);
    expect(r.ids).toHaveLength(RUN_IDS_LIMIT);
    expect(r.newIds).toHaveLength(RUN_IDS_LIMIT);
  });
});

describe("capture lag (Or, 4.12)", () => {
  it("newLeads carries seconds from Meta created_time to the run", () => {
    const r = summarizeRunIds(
      [{ id: "a", created_time: "2026-12-04T14:56:18+0000" }, { id: "b", created_time: "2026-12-04T13:00:00+0000" }],
      ["b"],
      new Date("2026-12-04T16:48:02Z"),
    );
    expect(r.newLeads).toEqual([{ id: "a", createdTime: "2026-12-04T14:56:18+0000", lagSec: 6704 }]);
  });
  it("no created_time → lagSec null", () => {
    expect(summarizeRunIds([{ id: "a" }], []).newLeads[0].lagSec).toBeNull();
  });
});
