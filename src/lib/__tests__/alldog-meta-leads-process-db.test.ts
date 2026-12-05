/**
 * AllDog — Meta intake processing with a fake DB: the atomic claim (two overlapping runs → one lead,
 * one message), retries reuse the lead (no second journal / task), stuck rows at the cap give up,
 * a repeated "failed" delivery status sends the basic template once.
 */
type Row = Record<string, any>;
const db = {
  intakes: [] as Row[],
  leads: [] as Row[],
  callLogs: [] as Row[],
  tasks: [] as Row[],
  messages: [] as Row[],
};

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (k === "NOT") return !matches(row, v);
    if (v && typeof v === "object" && !(v instanceof Date)) {
      if ("in" in v) return v.in.includes(row[k]);
      if ("lt" in v) return row[k] < v.lt;
      if ("gte" in v) return row[k] >= v.gte;
      if ("contains" in v) return typeof row[k] === "string" && row[k].includes(v.contains);
      if ("equals" in v) return row[k] == null;
      if ("not" in v) return row[k] !== v.not;
      return false;
    }
    return row[k] === v;
  });
}

const mockPrisma = {
  leadIntake: {
    findMany: jest.fn(async ({ where }: Row) => db.intakes.filter((r) => matches(r, where)).map((r) => ({ ...r }))),
    updateMany: jest.fn(async ({ where, data }: Row) => {
      const hits = db.intakes.filter((r) => matches(r, where));
      for (const r of hits) {
        for (const [k, v] of Object.entries(data)) r[k] = v && typeof v === "object" && "increment" in (v as Row) ? r[k] + (v as Row).increment : v;
        r.updatedAt = new Date();
      }
      return { count: hits.length };
    }),
    update: jest.fn(async ({ where, data }: Row) => {
      const r = db.intakes.find((x) => x.id === where.id)!;
      Object.assign(r, data, { updatedAt: new Date() });
      return r;
    }),
  },
  lead: {
    findFirst: jest.fn(async ({ where }: Row) => db.leads.find((l) => l.id === where.id) ?? null),
    findUnique: jest.fn(async ({ where }: Row) => db.leads.find((l) => l.id === where.id) ?? null),
    update: jest.fn(async ({ where, data }: Row) => Object.assign(db.leads.find((l) => l.id === where.id)!, data)),
  },
  leadStage: { findFirst: jest.fn(async ({ where }: Row) => (where.id === "st-contacted" ? { name: "נוצר קשר" } : null)) },
  callLog: { findFirst: jest.fn(async ({ where }: Row) => db.callLogs.find((c) => matches(c, where)) ?? null) },
  task: {
    findFirst: jest.fn(async ({ where }: Row) => db.tasks.find((t) => matches(t, where)) ?? null),
    update: jest.fn(async () => ({})),
  },
  waBotMessage: {
    findUnique: jest.fn(async ({ where }: Row) => db.messages.find((m) => m.waMessageId === where.waMessageId) ?? null),
    findMany: jest.fn(async ({ where }: Row) => db.messages.filter((m) => matches(m, where))),
    updateMany: jest.fn(async ({ where, data }: Row) => {
      const hits = db.messages.filter((m) => matches(m, where));
      hits.forEach((m) => Object.assign(m, data));
      return { count: hits.length };
    }),
    update: jest.fn(async ({ where, data }: Row) => Object.assign(db.messages.find((m) => m.id === where.id)!, data)),
    create: jest.fn(async ({ data }: Row) => {
      const m = { id: `m${db.messages.length + 1}`, ...data };
      db.messages.push(m);
      return m;
    }),
  },
  waBotConversation: { findUnique: jest.fn(async () => ({ businessId: "biz", phone: "972541234567" })) },
};
jest.mock("@/lib/prisma", () => ({ __esModule: true, default: mockPrisma }));
jest.mock("@/lib/rate-limit", () => ({ claimOnce: jest.fn(async () => true), releaseClaim: jest.fn() }));

const upsertImpl = async () => {
  // Slow on purpose: both runs are "inside" processing at the same time.
  await new Promise((r) => setTimeout(r, 5));
  const lead = { id: `lead${db.leads.length + 1}`, createdAt: new Date(), area: null, problem: null, startTimeframe: null };
  db.leads.push(lead);
  return { leadId: lead.id, created: true };
};
const upsertLeadFromContact = jest.fn(upsertImpl);
const addLeadCallLog = jest.fn(async (leadId: string, summary: string) => {
  db.callLogs.push({ leadId, summary });
});
const createLeadTask = jest.fn(async (businessId: string, leadId: string, t: Row) => {
  const task = { id: `t${db.tasks.length + 1}`, businessId, relatedEntityType: "LEAD", relatedEntityId: leadId, ...t };
  db.tasks.push(task);
  return task;
});
jest.mock("@/lib/alldog/leads", () => ({
  upsertLeadFromContact: (...a: unknown[]) => (upsertLeadFromContact as any)(...a),
  resolveLeadForContact: jest.fn(async () => ({ active: null, previous: null })),
  addLeadCallLog: (...a: unknown[]) => (addLeadCallLog as any)(...a),
  createLeadTask: (...a: unknown[]) => (createLeadTask as any)(...a),
}));
const findCustomersByPhone = jest.fn(async () => [] as Array<{ id: string }>);
const createTask = jest.fn(async () => ({ id: "orphan-task" }));
jest.mock("@/services/clients", () => ({
  findCustomersByPhone: (...a: unknown[]) => (findCustomersByPhone as any)(...a),
  createTask: (...a: unknown[]) => (createTask as any)(...a),
}));
const scheduleMetaFirstMessage = jest.fn(async () => ({ status: "scheduled" }));
const sendTemplateSteps = jest.fn();
jest.mock("@/lib/alldog-bot/wa", () => ({ sendTemplateSteps: (...a: unknown[]) => sendTemplateSteps(...a) }));
const alertAllDogFailure = jest.fn(async () => true);
jest.mock("@/lib/alldog/failure-alerts", () => ({ alertAllDogFailure: (...a: unknown[]) => (alertAllDogFailure as any)(...a) }));
jest.mock("@/lib/alldog/config", () => ({ allDogBusinessId: () => "biz", voiceAgentSettings: () => ({ salesRepUserId: null }) }));
const alertNewLeadIfEnabled = jest.fn(async () => undefined);
jest.mock("@/lib/lead-alert", () => ({ alertNewLeadIfEnabled: (...a: unknown[]) => (alertNewLeadIfEnabled as any)(...a) }));

import { processMetaIntakes, RETURNING_META_TASK_TITLE } from "@/lib/alldog/meta-leads/process";
import * as firstMessage from "@/lib/alldog/meta-leads/first-message";

const ENV = { ...process.env };
function intake(over: Row = {}): Row {
  const now = new Date();
  return {
    id: `i${db.intakes.length + 1}`,
    businessId: "biz",
    provider: "meta",
    externalId: `ext${db.intakes.length + 1}`,
    status: "received",
    attempts: 0,
    updatedAt: now,
    createdAt: now,
    sourceCreatedAt: new Date(now.getTime() - 30_000),
    answersJson: { parsed: { fullName: "דנה כהן", phone: "0541234567", area: "השרון", problem: "נביחות", startTimeframe: "בחודש הקרוב", consentGiven: true }, isOrganic: false },
    consentGiven: true,
    isTest: false,
    testPhone: false,
    campaignId: "c1",
    leadId: null,
    ...over,
  };
}

beforeEach(() => {
  db.intakes = [];
  db.leads = [];
  db.callLogs = [];
  db.tasks = [];
  db.messages = [];
  jest.clearAllMocks();
  process.env = { ...ENV, ALLDOG_META_LEADS_ENABLED: "true", ALLDOG_META_LEADS_WA_ENABLED: "true" };
  jest.spyOn(firstMessage, "scheduleMetaFirstMessage").mockImplementation(scheduleMetaFirstMessage as any);
});
afterAll(() => {
  process.env = ENV;
});

describe("processMetaIntakes", () => {
  it("two overlapping runs → one lead, one journal line, one message", async () => {
    db.intakes.push(intake());
    const [a, b] = await Promise.all([processMetaIntakes(), processMetaIntakes()]);
    expect(a.claimed + b.claimed).toBe(1);
    expect(upsertLeadFromContact).toHaveBeenCalledTimes(1);
    expect(db.callLogs).toHaveLength(1);
    expect(scheduleMetaFirstMessage).toHaveBeenCalledTimes(1);
    expect(db.intakes[0]).toMatchObject({ status: "created", leadId: "lead1", attempts: 1 });
  });

  it("retry after the lead was made: same lead, no second journal / task, message scheduled", async () => {
    db.intakes.push(intake({ sourceCreatedAt: null })); // late → task
    createLeadTask.mockImplementationOnce(async () => {
      throw new Error("task db down");
    });
    const first = await processMetaIntakes();
    expect(first.failed).toBe(1);
    expect(db.intakes[0]).toMatchObject({ status: "failed", leadId: "lead1" });
    await processMetaIntakes();
    expect(upsertLeadFromContact).toHaveBeenCalledTimes(1);
    expect(db.callLogs).toHaveLength(1);
    expect(db.tasks).toHaveLength(1);
    expect(db.tasks[0].title).toContain("נקלט באיחור");
    expect(db.intakes[0].status).toBe("created");
    await processMetaIntakes(); // created → never again
    expect(db.tasks).toHaveLength(1);
  });

  it("row with answers but no created_time is processed (late), not skipped", async () => {
    db.intakes.push(intake({ sourceCreatedAt: null }));
    const r = await processMetaIntakes();
    expect(r.created).toBe(1);
    expect(scheduleMetaFirstMessage).not.toHaveBeenCalled();
  });

  it("existing customer → no message even when merging", async () => {
    findCustomersByPhone.mockResolvedValueOnce([{ id: "cust1" }]);
    db.intakes.push(intake());
    await processMetaIntakes();
    expect(scheduleMetaFirstMessage).not.toHaveBeenCalled();
    expect(db.tasks[0].title).toContain("לקוח קיים");
  });

  it("merged into an existing lead → HIGH task for Racheli + a \"returning\" alert with the stage", async () => {
    db.leads.push({ id: "old-lead", name: "דנה כהן (ישן)", stage: "st-contacted", createdAt: new Date("2026-11-01"), area: null, problem: null, startTimeframe: null });
    upsertLeadFromContact.mockImplementationOnce(async () => ({ leadId: "old-lead", created: false }) as any);
    db.intakes.push(intake());
    await processMetaIntakes();
    const task = db.tasks.find((t) => t.title === RETURNING_META_TASK_TITLE);
    expect(task).toMatchObject({ priority: "HIGH", relatedEntityId: "old-lead" });
    expect(task!.description).toContain("שלב: נוצר קשר");
    expect(alertNewLeadIfEnabled).toHaveBeenCalledTimes(1);
    expect((alertNewLeadIfEnabled.mock.calls[0] as unknown[])[1]).toMatchObject({ name: "דנה כהן (ישן)", phone: "0541234567" });
    expect((alertNewLeadIfEnabled.mock.calls[0] as unknown[])[2]).toEqual({ kind: "returning", stageName: "נוצר קשר" });
    // A new lead → the normal alert (no kind).
    db.intakes.push(intake());
    await processMetaIntakes();
    expect(alertNewLeadIfEnabled).toHaveBeenCalledTimes(2);
    expect((alertNewLeadIfEnabled.mock.calls[1] as unknown[])[2]).toBeUndefined();
  });

  it("test lead (new or merged) → no alert at all", async () => {
    db.intakes.push(intake({ isTest: true, testPhone: true }));
    await processMetaIntakes();
    db.leads.push({ id: "old-lead", stage: null, createdAt: new Date("2026-11-01"), area: null, problem: null, startTimeframe: null });
    upsertLeadFromContact.mockImplementationOnce(async () => ({ leadId: "old-lead", created: false }) as any);
    db.intakes.push(intake({ isTest: true, testPhone: true }));
    await processMetaIntakes();
    expect(db.intakes.map((i) => i.status)).toEqual(["created", "merged"]);
    expect(alertNewLeadIfEnabled).not.toHaveBeenCalled();
    expect(db.tasks.some((t) => t.title === RETURNING_META_TASK_TITLE)).toBe(false);
  });

  it("3 failed attempts → alert Or + task for Racheli", async () => {
    upsertLeadFromContact.mockRejectedValue(new Error("db down"));
    db.intakes.push(intake());
    for (let i = 0; i < 4; i++) {
      db.intakes[0].updatedAt = new Date(0);
      await processMetaIntakes();
    }
    expect(db.intakes[0]).toMatchObject({ status: "failed", attempts: 3 });
    expect(alertAllDogFailure).toHaveBeenCalledTimes(1);
    expect(createTask).toHaveBeenCalledTimes(1);
    upsertLeadFromContact.mockImplementation(upsertImpl);
  });

  it("stuck in processing at the cap → give up once", async () => {
    db.intakes.push(intake({ status: "processing", attempts: 3, updatedAt: new Date(Date.now() - 60 * 60 * 1000) }));
    await processMetaIntakes();
    await processMetaIntakes();
    expect(db.intakes[0].status).toBe("failed");
    expect(alertAllDogFailure).toHaveBeenCalledTimes(1);
  });

  it("message skipped at queue time → journal line with the reason, no task", async () => {
    scheduleMetaFirstMessage.mockResolvedValueOnce({ status: "skipped", reason: "customer_wrote" } as any);
    db.intakes.push(intake());
    await processMetaIntakes();
    expect(db.callLogs.map((c) => c.summary).some((t) => t.includes("הלקוח כבר כתב לבוט"))).toBe(true);
    expect(db.tasks).toHaveLength(0);
  });

  it("flag off → nothing claimed", async () => {
    process.env.ALLDOG_META_LEADS_ENABLED = "false";
    db.intakes.push(intake());
    expect((await processMetaIntakes()).skipped).toBe("disabled");
    expect(db.intakes[0].status).toBe("received");
  });
});

describe("handleMetaLeadStatuses", () => {
  it("a repeated failed status sends the basic template once", async () => {
    db.messages.push(
      { id: "copy", conversationId: "conv", role: "assistant", kind: "meta_lead_template", waMessageId: "wFull" },
      { id: "q", conversationId: "conv", role: "system", kind: "meta_lead_sent", text: JSON.stringify({ leadId: "lead1", template: "meta_lead_first_contact", wamid: "wFull", test: false }) },
    );
    sendTemplateSteps.mockResolvedValue({ wamid: "wBasic", step: { name: "meta_lead_first_contact_basic", text: "…" }, fellBackFrom: [] });
    const body = { entry: [{ changes: [{ value: { metadata: { phone_number_id: "P1" }, statuses: [{ id: "wFull", status: "failed" }] } }] }] };
    await firstMessage.handleMetaLeadStatuses(body, "P1");
    await firstMessage.handleMetaLeadStatuses(body, "P1");
    expect(sendTemplateSteps).toHaveBeenCalledTimes(1);
    expect(sendTemplateSteps.mock.calls[0][1][0].name).toBe("meta_lead_first_contact_basic");
  });
});
