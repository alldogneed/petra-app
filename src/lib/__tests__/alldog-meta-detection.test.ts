/**
 * AllDog — "is this a Meta conversation?" across the other entry points (Or, 5.12):
 *   case 2: a Meta lead in mid-conversation calls (missed call) or fills the website form;
 *   case 3: a CLOSED Meta lead comes back (website form / straight to WhatsApp) → regular rules;
 *   the 5 reasons the first Meta template is skipped; an existing customer gets no bot.
 * Real scheduling / merge / detection code; only Prisma (an in-memory store) and I/O edges are faked.
 * Fixed clock: Tue 8.12.2026 23:10 Israel (quiet hours → nothing is sent inside a test, only queued).
 */
type Row = Record<string, any>;
const db = {
  leads: [] as Row[],
  stages: [] as Row[],
  intakes: [] as Row[],
  customers: [] as Row[],
  convs: [] as Row[],
  msgs: [] as Row[],
  callLogs: [] as Row[],
  tasks: [] as Row[],
};

function cmp(value: any, cond: any): boolean {
  if (cond === null || typeof cond !== "object" || cond instanceof Date) {
    return cond instanceof Date ? value instanceof Date && value.getTime() === cond.getTime() : value === cond;
  }
  return Object.entries(cond).every(([op, c]: [string, any]) => {
    switch (op) {
      case "in": return c.includes(value);
      case "not": return c !== null && typeof c === "object" && !(c instanceof Date) ? !cmp(value, c) : value !== c;
      case "gte": return value != null && +value >= +c;
      case "gt": return value != null && +value > +c;
      case "lte": return value != null && +value <= +c;
      case "lt": return value != null && +value < +c;
      case "contains": return typeof value === "string" && value.includes(c);
      case "startsWith": return typeof value === "string" && value.startsWith(c);
      case "endsWith": return typeof value === "string" && value.endsWith(c);
      default: return true; // relations / modes: not needed here
    }
  });
}
function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (k === "NOT") return true; // only "answersJson is not null" here — every test row has answers
    if (k === "OR") return (v as Row[]).some((w) => matches(row, w));
    if (k === "AND") return (v as Row[]).every((w) => matches(row, w));
    if (k === "businessId_phone") return row.businessId === v.businessId && row.phone === v.phone;
    return cmp(row[k], v);
  });
}
let seq = 0;
function table(rows: () => Row[]) {
  const t = {
    findMany: jest.fn(async ({ where }: Row = {}) => rows().filter((r) => matches(r, where))),
    findFirst: jest.fn(async ({ where, orderBy }: Row = {}) => {
      const hits = rows().filter((r) => matches(r, where));
      if (orderBy?.createdAt === "desc") hits.sort((a, b) => b.createdAt - a.createdAt);
      return hits[0] ?? null;
    }),
    findUnique: jest.fn(async ({ where }: Row = {}) => rows().find((r) => matches(r, where)) ?? null),
    count: jest.fn(async ({ where }: Row = {}) => rows().filter((r) => matches(r, where)).length),
    create: jest.fn(async ({ data }: Row) => {
      const r = { id: `id${++seq}`, createdAt: new Date(), ...data };
      rows().push(r);
      return r;
    }),
    update: jest.fn(async ({ where, data }: Row) => Object.assign(rows().find((r) => matches(r, where))!, data)),
    updateMany: jest.fn(async ({ where, data }: Row) => {
      const hits = rows().filter((r) => matches(r, where));
      hits.forEach((r) => Object.assign(r, data));
      return { count: hits.length };
    }),
    upsert: jest.fn(async ({ where, create, update }: Row) => {
      const hit = rows().find((r) => matches(r, where));
      if (hit) return Object.assign(hit, update);
      return t.create({ data: create });
    }),
  };
  return t;
}
const mockPrisma: Row = {
  lead: table(() => db.leads),
  leadStage: table(() => db.stages),
  leadIntake: table(() => db.intakes),
  customer: table(() => db.customers),
  waBotConversation: table(() => db.convs),
  waBotMessage: table(() => db.msgs),
  callLog: table(() => db.callLogs),
  task: table(() => db.tasks),
  availabilityBlock: { findMany: jest.fn(async () => []) },
  timelineEvent: table(() => []),
  business: { findUnique: jest.fn(async () => ({ tier: "pro", phone: null, name: "AllDog", featureOverrides: null })) },
};
mockPrisma.$transaction = jest.fn(async (arg: unknown) => (typeof arg === "function" ? (arg as (t: Row) => unknown)(mockPrisma) : Promise.all(arg as unknown[])));
jest.mock("@/lib/prisma", () => ({ __esModule: true, default: mockPrisma, prisma: mockPrisma }));
jest.mock("@/lib/alldog/config", () => ({
  allDogBusinessId: () => "biz",
  isAllDogBusiness: (b: string) => b === "biz",
  isWaBotEnabled: () => true,
  voiceAgentSettings: () => ({ salesRepUserId: "u-racheli" }),
}));
jest.mock("@/lib/alldog/holidays", () => ({ holidayBlocks: jest.fn(async () => []) }));
jest.mock("@/lib/alldog/voice-agent/paycall-guard", () => ({ missedCallSendAt: jest.fn(async (t: Date) => t), missedCallVoiceCheck: jest.fn(async () => null) }));
jest.mock("@/lib/rate-limit", () => ({ claimOnce: jest.fn(async () => true), releaseClaim: jest.fn() }));
jest.mock("@/lib/google-contacts", () => ({ syncLeadToGoogleContacts: jest.fn(async () => undefined) }));
jest.mock("@/lib/alldog/failure-alerts", () => ({ alertAllDogFailure: jest.fn(async () => true) }));
jest.mock("@/lib/lead-alert", () => ({ alertNewLeadIfEnabled: jest.fn(async () => undefined) }));
jest.mock("@/lib/reminder-service", () => ({ ...jest.requireActual("@/lib/reminder-service"), scheduleLeadFollowup: jest.fn(async () => undefined) }));
const sendTemplateSteps = jest.fn();
jest.mock("@/lib/alldog-bot/wa", () => ({ sendTemplateSteps: (...a: unknown[]) => sendTemplateSteps(...a), sendText: jest.fn() }));

import { metaRulesApply } from "@/lib/alldog-bot/meta-conversation";
import { scheduleMetaFirstMessage, META_FIRST_KINDS } from "@/lib/alldog/meta-leads/first-message";
import { processMetaIntakes } from "@/lib/alldog/meta-leads/process";
import { scheduleFormLeadWhatsApp } from "@/lib/alldog/form-lead-wa";
import { mergeFormIntoActiveLead } from "@/lib/alldog/form-lead-merge";
import { scheduleMissedCallWhatsApp } from "@/lib/alldog/missed-call-wa";
import { resolveLeadForContact } from "@/lib/alldog/leads";
import { FORM_LEAD_KINDS } from "@/lib/alldog/form-lead-rules";
import { MISSED_CALL_KINDS } from "@/lib/alldog/missed-call-rules";
import { decideNudge } from "@/lib/alldog-bot/nudge-rules";

const NOW = new Date("2026-12-08T21:10:00Z"); // Tue 23:10 Israel
const H = 60 * 60 * 1000;
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const MOBILE = "0541234567";
const WA = "972541234567";
const ENV = { ...process.env };

function conv(over: Row = {}): Row {
  const c = { id: "c1", businessId: "biz", phone: WA, leadId: "meta-lead", status: "active", lastInboundAt: null, createdAt: ago(48 * H), ...over };
  db.convs.push(c);
  return c;
}
function sysMsg(kind: string, at: Date): void {
  db.msgs.push({ id: `m${db.msgs.length + 1}`, conversationId: "c1", role: "system", kind, text: "{}", createdAt: at });
}
const flagOn = () => (process.env.ALLDOG_META_BOT_RULES_ENABLED = "true");
const convRef = () => ({ businessId: "biz", phone: WA, leadId: db.convs[0]?.leadId ?? null });

beforeAll(() => {
  jest.useFakeTimers({ now: NOW, doNotFake: ["nextTick", "setImmediate", "setTimeout", "setInterval", "clearTimeout", "clearInterval", "queueMicrotask", "hrtime", "performance"] });
});
afterAll(() => {
  jest.useRealTimers();
  process.env = ENV;
});
beforeEach(() => {
  seq = 0;
  db.leads = [{ id: "meta-lead", businessId: "biz", name: "דנה כהן", phone: MOBILE, source: "מטה · טופס", stage: "open", createdAt: ago(5 * H), lastContactedAt: ago(1 * H), customerId: null }];
  db.stages = [
    { id: "open", businessId: "biz", name: "ליד חדש", isWon: false, isLost: false, sortOrder: 0 },
    { id: "lost", businessId: "biz", name: "לא רלוונטי", isWon: false, isLost: true, sortOrder: 9 },
    { id: "won", businessId: "biz", name: "נסגר", isWon: true, isLost: false, sortOrder: 8 },
  ];
  db.intakes = [{ id: "i1", businessId: "biz", provider: "meta", leadId: "meta-lead", status: "created" }];
  db.customers = [];
  db.convs = [];
  db.msgs = [];
  db.callLogs = [];
  db.tasks = [];
  sendTemplateSteps.mockReset();
  process.env = {
    ...ENV,
    ALLDOG_WA_TOKEN: "test",
    ALLDOG_WA_PHONE_NUMBER_ID: "test",
    ALLDOG_META_LEADS_ENABLED: "true",
    ALLDOG_META_LEADS_WA_ENABLED: "true",
    ALLDOG_FORM_WA_ENABLED: "true",
    ALLDOG_FORM_WA_SINCE: "2026-12-01T00:00:00Z",
    ALLDOG_MISSED_CALL_WA_ENABLED: "true",
    ALLDOG_MISSED_CALL_WA_SINCE: "2026-12-01T00:00:00Z",
    PAYCALL_BUSINESS_ID: "biz",
  };
  delete process.env.ALLDOG_META_BOT_RULES_ENABLED;
  delete process.env.ALLDOG_META_TEST_PHONES;
});

const missedCall = () => scheduleMissedCallWhatsApp({ ID: `call-${++seq}`, START: "2026-12-08 23:05:00", CALLERID: MOBILE, PR_NUMBER: "033818670" }, { leadId: "meta-lead" });
const websiteForm = async () => {
  const input = { businessId: "biz", phone: MOBILE, name: "דנה כהן", source: "אתר · טופס צור קשר" };
  const joined = await mergeFormIntoActiveLead(input, NOW);
  const leadId = joined?.id ?? (await mockPrisma.lead.create({ data: { businessId: "biz", name: "דנה כהן", phone: MOBILE, source: input.source, stage: "open", lastContactedAt: null, customerId: null } })).id;
  const r = await scheduleFormLeadWhatsApp({ businessId: "biz", leadId, name: "דנה כהן", phone: MOBILE, source: input.source, createdAt: NOW });
  return { joined: !!joined, leadId, r };
};

describe("case 2 — an open Meta lead in mid-conversation", () => {
  it("missed call within 24h of the customer's last message → no opening; still a Meta conversation", async () => {
    flagOn();
    conv({ lastInboundAt: ago(1 * H) });
    expect(await missedCall()).toMatchObject({ status: "skipped", reason: "active_conversation" });
    expect(db.msgs).toHaveLength(0);
    expect(await metaRulesApply(convRef())).toBe(true);
  });

  it("missed call while the conversation is with a rep (handoff) → no opening", async () => {
    conv({ status: "handoff", lastInboundAt: ago(30 * H) });
    expect(await missedCall()).toMatchObject({ status: "skipped", reason: "active_conversation" });
  });

  it("missed call after >24h of silence → the missed-call message is queued, the call stays on the Meta lead → Meta rules go on", async () => {
    flagOn();
    conv({ lastInboundAt: ago(30 * H) });
    expect((await resolveLeadForContact("biz", MOBILE, NOW)).active?.id).toBe("meta-lead"); // PayCall logs the call on it
    expect(await missedCall()).toMatchObject({ status: "scheduled" });
    expect(db.msgs.map((m) => m.kind)).toEqual([MISSED_CALL_KINDS.pending]);
    expect(db.convs[0].leadId).toBe("meta-lead");
    expect(await metaRulesApply(convRef())).toBe(true);
  });

  it("website form within 24h → joins the Meta lead, no opening; still a Meta conversation", async () => {
    flagOn();
    conv({ lastInboundAt: ago(1 * H) });
    const { joined, leadId, r } = await websiteForm();
    expect(joined).toBe(true);
    expect(leadId).toBe("meta-lead");
    expect(r).toMatchObject({ status: "skipped", reason: "active_conversation" });
    expect(db.leads).toHaveLength(1);
    expect(await metaRulesApply(convRef())).toBe(true);
  });

  it("website form after >24h of silence → joins the Meta lead AND the website opening is queued; Meta rules go on", async () => {
    flagOn();
    conv({ lastInboundAt: ago(30 * H) });
    sysMsg(META_FIRST_KINDS.sent, ago(30 * H));
    const { joined, r } = await websiteForm();
    expect(joined).toBe(true);
    expect(r).toMatchObject({ status: "scheduled" });
    expect(db.msgs.map((m) => m.kind)).toContain(FORM_LEAD_KINDS.pending);
    expect(db.convs[0].leadId).toBe("meta-lead");
    expect(await metaRulesApply(convRef())).toBe(true);
  });
});

describe("case 3 — a CLOSED Meta lead comes back a month later", () => {
  beforeEach(() => {
    db.leads[0].stage = "lost";
    db.leads[0].createdAt = ago(40 * 24 * H);
    db.leads[0].lastContactedAt = ago(35 * 24 * H);
  });

  it("straight to WhatsApp (conversation still linked to the closed Meta lead) → regular rules", async () => {
    flagOn();
    conv({ lastInboundAt: ago(35 * 24 * H) });
    expect(await metaRulesApply(convRef())).toBe(false);
    db.leads[0].stage = "won";
    expect(await metaRulesApply(convRef())).toBe(false);
    db.leads[0].stage = "open"; // the same lead while it was open
    expect(await metaRulesApply(convRef())).toBe(true);
  });

  it("through the website form → a new lead, no website opening (returning contact), regular rules", async () => {
    flagOn();
    conv({ lastInboundAt: ago(35 * 24 * H) });
    const { joined, leadId, r } = await websiteForm();
    expect(joined).toBe(false);
    expect(leadId).not.toBe("meta-lead");
    expect(r).toMatchObject({ status: "skipped", reason: "returning_contact" });
    expect(db.convs[0].leadId).toBe("meta-lead"); // not relinked by the skipped schedule …
    expect(await metaRulesApply(convRef())).toBe(false); // … and still regular: the old Meta lead is closed
    expect(await metaRulesApply({ ...convRef(), leadId: leadId })).toBe(false);
  });
});

describe("first Meta template — the 5 skip reasons (scheduleMetaFirstMessage)", () => {
  const schedule = () =>
    scheduleMetaFirstMessage({ businessId: "biz", leadId: "meta-lead", intakeId: "i1", waId: WA, mobile: MOBILE, firstName: "דנה", problem: "נביחות", test: false, processedAt: NOW });

  it("baseline: no conversation → queued", async () => {
    expect(await schedule()).toMatchObject({ status: "scheduled" });
    expect(db.msgs.map((m) => m.kind)).toEqual([META_FIRST_KINDS.pending]);
  });
  it("1a. the customer wrote to the bot in the last 24h → skipped", async () => {
    conv({ lastInboundAt: ago(3 * H) });
    expect(await schedule()).toMatchObject({ status: "skipped", reason: "active_conversation" });
  });
  it("1b. the customer wrote after leaving the form → skipped", async () => {
    conv({ lastInboundAt: ago(30 * 1000) });
    expect(await schedule()).toMatchObject({ status: "skipped", reason: "customer_wrote" });
  });
  it("2. the conversation is with a rep (handoff) → skipped", async () => {
    conv({ status: "handoff", lastInboundAt: ago(5 * 24 * H) });
    expect(await schedule()).toMatchObject({ status: "skipped", reason: "active_conversation" });
  });
  it("3. the customer asked to stop → skipped", async () => {
    conv({ status: "stopped", lastInboundAt: ago(5 * 24 * H) });
    expect(await schedule()).toMatchObject({ status: "skipped", reason: "stopped" });
  });
  it("4. a missed-call message went out in the last 24h → skipped; 2 days ago → queued", async () => {
    conv({ lastInboundAt: null });
    sysMsg(MISSED_CALL_KINDS.sent, ago(2 * H));
    expect(await schedule()).toMatchObject({ status: "skipped", reason: "missed_call_sent" });
    db.msgs = [];
    sysMsg(MISSED_CALL_KINDS.sent, ago(48 * H));
    expect(await schedule()).toMatchObject({ status: "scheduled" });
  });
  it("5. another automatic opening (website form) went out in the last 24h → skipped; 2 days ago → queued", async () => {
    conv({ lastInboundAt: null });
    sysMsg(FORM_LEAD_KINDS.sent, ago(2 * H));
    expect(await schedule()).toMatchObject({ status: "skipped", reason: "sent_recently" });
    db.msgs = [];
    sysMsg(FORM_LEAD_KINDS.sent, ago(48 * H));
    expect(await schedule()).toMatchObject({ status: "scheduled" });
  });
});

describe("existing customer fills the Meta form", () => {
  it("no bot (nothing queued), the lead is created and Racheli gets a task", async () => {
    db.leads = [];
    db.intakes = [];
    db.customers = [{ id: "cust-1", businessId: "biz", name: "דנה כהן", phone: MOBILE, phoneNorm: "972541234567", updatedAt: NOW }];
    db.intakes.push({
      id: "i9", businessId: "biz", provider: "meta", externalId: "ext9", status: "received", attempts: 0, updatedAt: NOW, createdAt: NOW,
      sourceCreatedAt: ago(40_000), consentGiven: true, isTest: false, testPhone: false, campaignId: null, leadId: null, lastError: null,
      answersJson: { parsed: { fullName: "דנה כהן", phone: MOBILE, area: "השרון", problem: "נביחות", startTimeframe: "בחודש הקרוב", consentGiven: true }, isOrganic: true },
    });
    const r = await processMetaIntakes({ now: NOW });
    expect(r).toMatchObject({ failed: 0 });
    expect(db.msgs.filter((m) => m.kind === META_FIRST_KINDS.pending)).toHaveLength(0);
    expect(db.convs).toHaveLength(0);
    expect(sendTemplateSteps).not.toHaveBeenCalled();
    expect(db.tasks).toHaveLength(1);
    expect(db.tasks[0].assigneeUserId).toBe("u-racheli");
    expect(db.tasks[0].title).toContain("לקוח קיים");
  });
});

describe("customer asked to stop (msg #9) and the Meta lead was closed → the bot never writes first", () => {
  beforeEach(() => {
    db.leads[0].stage = "lost";
    db.leads[0].createdAt = ago(40 * 24 * H);
    db.leads[0].lastContactedAt = ago(35 * 24 * H);
    conv({ status: "stopped", lastInboundAt: ago(35 * 24 * H) });
  });

  it.each([["flag on"], ["flag off"]])("%s: regular rules now, and still: no missed-call message, no website opening, no Meta template, no reminder", async (mode) => {
    if (mode === "flag on") flagOn();
    expect(await metaRulesApply(convRef())).toBe(false); // closed → back to the regular behaviour
    expect(await missedCall()).toMatchObject({ status: "skipped", reason: "stopped" });
    const { r } = await websiteForm();
    expect(r.status).toBe("skipped");
    expect(
      await scheduleMetaFirstMessage({ businessId: "biz", leadId: "meta-lead", intakeId: "i2", waId: WA, mobile: MOBILE, firstName: "דנה", problem: null, test: false, processedAt: NOW }),
    ).toMatchObject({ status: "skipped", reason: "stopped" });
    expect(decideNudge({ status: "stopped", lastHumanAt: null, messages: [{ role: "assistant", kind: "", text: "?", createdAt: ago(1 * H) }] as any, now: NOW })).toMatchObject({ action: "none" });
    expect(db.msgs).toHaveLength(0); // nothing queued
    expect(db.convs[0].status).toBe("stopped");
    expect(sendTemplateSteps).not.toHaveBeenCalled();
  });

  it("a new website lead later (no earlier lead left) is still blocked by the stopped conversation", async () => {
    db.leads = [];
    const r = await scheduleFormLeadWhatsApp({ businessId: "biz", leadId: "new-lead", name: "דנה כהן", phone: MOBILE, source: "אתר · טופס צור קשר", createdAt: NOW });
    expect(r).toMatchObject({ status: "skipped", reason: "stopped" });
    expect(db.msgs).toHaveLength(0);
  });
});
