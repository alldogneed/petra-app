/**
 * AllDog — Meta intake → lead through the REAL upsertLeadFromContact + createLead (services/clients),
 * only Prisma faked. Catches what the mocked-lead tests cannot: createLead's sanitizeName dropped the
 * "[בדיקה]" brackets in production (5.12.2026).
 */
type Row = Record<string, any>;
const store = { leads: [] as Row[], callLogs: [] as Row[], tasks: [] as Row[], intakes: [] as Row[] };

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (v && typeof v === "object" && !(v instanceof Date)) {
      if ("in" in v) return v.in.includes(row[k]);
      if ("contains" in v) return typeof row[k] === "string" && row[k].includes(v.contains);
      if ("not" in v) return row[k] !== v.not;
      return true; // relations / ranges: not needed for these cases
    }
    return row[k] === v;
  });
}

function table(rows: () => Row[]) {
  return {
    findMany: jest.fn(async ({ where }: Row = {}) => rows().filter((r) => matches(r, where))),
    findFirst: jest.fn(async ({ where }: Row = {}) => rows().find((r) => matches(r, where)) ?? null),
    findUnique: jest.fn(async ({ where }: Row = {}) => rows().find((r) => matches(r, where)) ?? null),
    count: jest.fn(async () => rows().length),
    create: jest.fn(async ({ data }: Row) => {
      const r = { id: `${rows().length + 1}-${Math.random().toString(36).slice(2, 6)}`, createdAt: new Date(), ...data };
      rows().push(r);
      return { ...r, customer: null, callLogs: [] };
    }),
    update: jest.fn(async ({ where, data }: Row) => Object.assign(rows().find((r) => r.id === where.id)!, data)),
    updateMany: jest.fn(async ({ where, data }: Row) => {
      const hits = rows().filter((r) => matches(r, where));
      for (const r of hits) {
        for (const [k, v] of Object.entries(data)) r[k] = v && typeof v === "object" && "increment" in (v as Row) ? r[k] + (v as Row).increment : v;
      }
      return { count: hits.length };
    }),
  };
}

const empty = () => [] as Row[];
const mockPrisma: Row = {
  lead: table(() => store.leads),
  callLog: table(() => store.callLogs),
  task: table(() => store.tasks),
  leadIntake: table(() => store.intakes),
  customer: table(empty),
  leadStage: { ...table(empty), findFirst: jest.fn(async () => ({ id: "stage-new", name: "חדש" })), findMany: jest.fn(async () => [{ id: "stage-new", name: "חדש", sortOrder: 0 }]), count: jest.fn(async () => 1), createMany: jest.fn(async () => ({ count: 0 })) },
  business: { ...table(empty), findUnique: jest.fn(async () => ({ tier: "pro", phone: null, name: "AllDog", featureOverrides: null })) },
  waBotConversation: table(empty),
  waBotMessage: table(empty),
  timelineEvent: table(empty),
};
mockPrisma.$transaction = jest.fn(async (arg: unknown) => (typeof arg === "function" ? (arg as (t: Row) => unknown)(mockPrisma) : Promise.all(arg as unknown[])));
jest.mock("@/lib/prisma", () => ({ __esModule: true, default: mockPrisma }));
jest.mock("@/lib/rate-limit", () => ({ claimOnce: jest.fn(async () => true), releaseClaim: jest.fn() }));
jest.mock("@/lib/google-contacts", () => ({ syncLeadToGoogleContacts: jest.fn(async () => undefined) }));
jest.mock("@/lib/alldog/failure-alerts", () => ({ alertAllDogFailure: jest.fn(async () => true) }));
jest.mock("@/lib/alldog/config", () => ({ allDogBusinessId: () => "biz", voiceAgentSettings: () => ({ salesRepUserId: null }) }));
jest.mock("@/lib/alldog-bot/wa", () => ({ sendTemplateSteps: jest.fn() }));
const scheduleMetaFirstMessage = jest.fn(async (_i: Record<string, unknown>) => ({ status: "scheduled" }));
jest.mock("@/lib/alldog/meta-leads/first-message", () => ({ scheduleMetaFirstMessage: (i: Record<string, unknown>) => scheduleMetaFirstMessage(i) }));
jest.mock("@/lib/reminder-service", () => ({ ...jest.requireActual("@/lib/reminder-service"), scheduleLeadFollowup: jest.fn(async () => undefined) }));
const alertNewLeadIfEnabled = jest.fn(async (_b: string, _l: Record<string, unknown>) => undefined);
jest.mock("@/lib/lead-alert", () => ({ alertNewLeadIfEnabled: (b: string, l: Record<string, unknown>) => alertNewLeadIfEnabled(b, l) }));

import { processMetaIntakes } from "@/lib/alldog/meta-leads/process";
import { metaRulesApply } from "@/lib/alldog-bot/meta-conversation";

const ENV = { ...process.env };
function intake(parsed: Row, over: Row = {}): Row {
  const now = new Date();
  return {
    id: `i${store.intakes.length + 1}`,
    businessId: "biz",
    provider: "meta",
    externalId: `ext${store.intakes.length + 1}`,
    status: "received",
    attempts: 0,
    updatedAt: now,
    createdAt: now,
    sourceCreatedAt: new Date(now.getTime() - 40_000),
    answersJson: { parsed: { area: "השרון", problem: "נביחות", startTimeframe: "בחודש הקרוב", consentGiven: true, ...parsed }, isOrganic: true },
    consentGiven: true,
    isTest: false,
    testPhone: false,
    campaignId: null,
    leadId: null,
    lastError: null,
    ...over,
  };
}

beforeEach(() => {
  store.leads = [];
  store.callLogs = [];
  store.tasks = [];
  store.intakes = [];
  scheduleMetaFirstMessage.mockClear();
  alertNewLeadIfEnabled.mockClear();
  process.env = { ...ENV, ALLDOG_META_LEADS_ENABLED: "true" };
  delete process.env.ALLDOG_META_LEADS_WA_ENABLED;
});
afterAll(() => {
  process.env = ENV;
});

describe("Meta intake → real createLead", () => {
  it("test lead keeps the (בדיקה) prefix and every form field", async () => {
    store.intakes.push(intake({ fullName: "בדיקה פטרה", phone: "+972500000000" }, { isTest: true, testPhone: true }));
    const r = await processMetaIntakes({ now: new Date() });
    expect(r).toMatchObject({ created: 1, failed: 0 });
    expect(store.intakes[0]).toMatchObject({ status: "created", lastError: null });
    const lead = store.leads[0];
    expect(lead).toMatchObject({
      name: "(בדיקה) בדיקה פטרה",
      phone: "0500000000",
      source: "מטה · טופס · בדיקה",
      area: "השרון",
      problem: "נביחות",
      startTimeframe: "בחודש הקרוב",
      trafficSource: "social",
      medium: "facebook_lead_form",
    });
    expect(store.callLogs.map((c) => c.summary).join("\n")).toContain("שליחת וואטסאפ ללידים ממטה כבויה");
    expect(store.tasks).toHaveLength(0);
  });

  it.each([
    ["ד\"ר יעל בן-דוד"],
    ["אור'לי כהן"],
    ["Dana Smith"],
    ["דנה 🐶 כהן"],
  ])("real customer name %s is stored as typed", async (fullName) => {
    store.intakes.push(intake({ fullName, phone: "0541234567" }));
    await processMetaIntakes({ now: new Date() });
    expect(store.intakes[0].status).toBe("created");
    expect(store.leads[0].name).toBe(fullName);
    expect(store.leads[0].source).toBe("מטה · טופס");
  });

  it.each([["+447911123456"], ["+1 415 555 0100"], ["12345"]])("phone %s (not Israeli / broken) → lead without phone, journal + task with the number, no message", async (phone) => {
    store.intakes.push(intake({ fullName: "דנה כהן", phone }));
    const r = await processMetaIntakes({ now: new Date() });
    expect(r).toMatchObject({ created: 1, failed: 0 });
    expect(store.leads[0].phone ?? null).toBeNull();
    const journal = store.callLogs.map((c) => c.summary).join("\n");
    expect(journal).toContain(`טלפון כפי שהוקלד בטופס: ${phone}`);
    expect(journal).toContain("טלפון לא תקין או לא ישראלי");
    expect(store.tasks).toHaveLength(1);
    expect(store.tasks[0].title).toBe("ליד ממטה — טלפון לא תקין או לא ישראלי, לחזור ידנית");
    expect(store.tasks[0].description).toContain(phone);
    expect(scheduleMetaFirstMessage).not.toHaveBeenCalled();
  });

  it("two leads without a valid phone never merge into each other", async () => {
    store.intakes.push(intake({ fullName: "דנה כהן", phone: "+447911123456" }));
    store.intakes.push(intake({ fullName: "יוסי לוי", phone: "+447911999999" }));
    const r = await processMetaIntakes({ now: new Date() });
    expect(r).toMatchObject({ created: 2, merged: 0, failed: 0 });
    expect(store.leads.map((l) => l.name)).toEqual(["דנה כהן", "יוסי לוי"]);
    expect(new Set(store.intakes.map((i) => i.leadId)).size).toBe(2);
  });

  it("Israeli landline → normal lead with the phone, no WhatsApp, task to call", async () => {
    store.intakes.push(intake({ fullName: "דנה כהן", phone: "03-1234567" }));
    await processMetaIntakes({ now: new Date() });
    expect(store.leads[0].phone).toBe("031234567");
    expect(store.tasks).toHaveLength(1);
    expect(store.tasks[0].title).toBe("ליד ממטה — לחזור טלפונית (אין וואטסאפ (לא נייד ישראלי))");
    expect(scheduleMetaFirstMessage).not.toHaveBeenCalled();
  });

  it("name that is only brackets / tags → \"ליד ממטה\", no failure", async () => {
    store.intakes.push(intake({ fullName: "[]", phone: "0541234567" }));
    store.intakes.push(intake({ fullName: "<b></b>", phone: "0549999999" }));
    const r = await processMetaIntakes({ now: new Date() });
    expect(r).toMatchObject({ created: 2, failed: 0 });
    expect(store.leads.map((l) => l.name)).toEqual(["ליד ממטה", "ליד ממטה"]);
  });

  it.each([
    ['ד"ר יעל כהן', "יעל"],
    ["הרב משה", "משה"],
    ['עו"ד דנה לוי', "דנה"],
    ["🐶 דנה", "דנה"],
    ["[דנה]", "דנה"],
    ["דנה123", null],
    ["דנה", "דנה"],
    ["Dana Smith", "Dana"],
    ["", null],
  ])("{{1}} for %s → %s (WhatsApp on)", async (fullName, first) => {
    process.env.ALLDOG_META_LEADS_WA_ENABLED = "true";
    store.intakes.push(intake({ fullName, phone: "0541234567" }));
    await processMetaIntakes({ now: new Date() });
    expect(store.intakes[0].status).toBe("created");
    expect(scheduleMetaFirstMessage).toHaveBeenCalledTimes(1);
    expect(scheduleMetaFirstMessage.mock.calls[0][0].firstName).toBe(first);
  });

  it("new lead → one \"ליד חדש נכנס\" alert with the form details; a second run → none", async () => {
    store.intakes.push(intake({ fullName: "דנה כהן", phone: "0541234567" }));
    await processMetaIntakes({ now: new Date() });
    expect(alertNewLeadIfEnabled).toHaveBeenCalledTimes(1);
    expect(alertNewLeadIfEnabled.mock.calls[0][1]).toMatchObject({ name: "דנה כהן", phone: "0541234567", requestedService: "נביחות", city: "השרון", source: "מטה · טופס" });
    // A second run claims nothing (the row is done) → still one alert.
    await processMetaIntakes({ now: new Date() });
    expect(alertNewLeadIfEnabled).toHaveBeenCalledTimes(1);
  });

  it("Meta form merged into an existing bot lead → the part-1 rules apply to that conversation (flag on only)", async () => {
    // stage-open: the mock leadStage.findMany returns "stage-new" for every query (= closed).
    store.leads.push({ id: "old", businessId: "biz", name: "דנה כהן", phone: "0541234567", source: "וואטסאפ · בוט", stage: "stage-open", lastContactedAt: null, createdAt: new Date(Date.now() - 86_400_000), customerId: null });
    store.intakes.push(intake({ fullName: "דנה כהן", phone: "0541234567" }));
    const r = await processMetaIntakes({ now: new Date() });
    expect(r).toMatchObject({ created: 0, merged: 1, failed: 0 });
    expect(store.leads).toHaveLength(1);
    expect(store.leads[0].source).toBe("וואטסאפ · בוט"); // the old source stays — detection must not rely on it
    expect(store.intakes[0].leadId).toBe("old");

    const conv = { businessId: "biz", phone: "972541234567", leadId: "old" };
    expect(await metaRulesApply(conv)).toBe(false); // flag off → nothing changes
    process.env.ALLDOG_META_BOT_RULES_ENABLED = "true";
    try {
      expect(await metaRulesApply(conv)).toBe(true);
      expect(await metaRulesApply({ ...conv, leadId: null })).toBe(true); // conversation not linked yet → found by phone
      expect(await metaRulesApply({ businessId: "biz", phone: "972549999999", leadId: "other" })).toBe(false); // no Meta intake
    } finally {
      delete process.env.ALLDOG_META_BOT_RULES_ENABLED;
    }
  });
});
