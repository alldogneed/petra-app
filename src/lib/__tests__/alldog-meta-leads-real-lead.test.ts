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
  leadStage: { ...table(empty), findFirst: jest.fn(async () => ({ id: "stage-new", name: "חדש" })), findMany: jest.fn(async () => [{ id: "stage-new", name: "חדש", sortOrder: 0 }]) },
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
jest.mock("@/lib/reminder-service", () => ({ ...jest.requireActual("@/lib/reminder-service"), scheduleLeadFollowup: jest.fn(async () => undefined) }));

import { processMetaIntakes } from "@/lib/alldog/meta-leads/process";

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
});
