/**
 * AllDog part 4 — watchdog for Meta leads not handled by Racheli (watchdog.ts + racheliHoursMsBetween).
 * Real watchdog / detection code; Prisma = in-memory store; the WhatsApp senders are mocks.
 */
type Row = Record<string, any>;
const db = { leads: [] as Row[], stages: [] as Row[], intakes: [] as Row[], convs: [] as Row[], msgs: [] as Row[], callLogs: [] as Row[], tasks: [] as Row[], blocks: [] as Row[], audit: [] as Row[] };

function cmp(value: any, cond: any): boolean {
  if (cond === null || typeof cond !== "object" || cond instanceof Date) {
    return cond instanceof Date ? value instanceof Date && value.getTime() === cond.getTime() : value === cond;
  }
  return Object.entries(cond).every(([op, c]: [string, any]) => {
    switch (op) {
      case "in": return c.includes(value);
      case "not": return value !== c;
      case "gte": return value != null && +value >= +c;
      case "gt": return value != null && +value > +c;
      case "lte": return value != null && +value <= +c;
      case "lt": return value != null && +value < +c;
      case "contains": return typeof value === "string" && value.includes(c);
      case "startsWith": return typeof value === "string" && value.startsWith(c);
      case "endsWith": return typeof value === "string" && value.endsWith(c);
      default: return true;
    }
  });
}
function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (k === "OR") return (v as Row[]).some((w) => matches(row, w));
    return cmp(row[k], v);
  });
}
let seq = 0;
function table(rows: () => Row[]) {
  return {
    findMany: jest.fn(async ({ where }: Row = {}) => rows().filter((r) => matches(r, where))),
    findFirst: jest.fn(async ({ where }: Row = {}) => rows().find((r) => matches(r, where)) ?? null),
    create: jest.fn(async ({ data }: Row) => {
      const r = { id: `id${++seq}`, createdAt: new Date(), ...data };
      rows().push(r);
      return r;
    }),
    update: jest.fn(async ({ where, data }: Row) => Object.assign(rows().find((r) => matches(r, where))!, data)),
  };
}
const mockPrisma: Row = {
  lead: table(() => db.leads),
  leadStage: table(() => db.stages),
  leadIntake: table(() => db.intakes),
  waBotConversation: table(() => db.convs),
  waBotMessage: table(() => db.msgs),
  callLog: table(() => db.callLogs),
  task: table(() => db.tasks),
  availabilityBlock: table(() => db.blocks),
  auditLog: table(() => db.audit),
};
jest.mock("@/lib/prisma", () => ({ __esModule: true, default: mockPrisma, prisma: mockPrisma }));
jest.mock("@/lib/alldog/config", () => ({
  allDogBusinessId: () => "biz",
  isAllDogBusiness: (b: string) => b === "biz",
  isWaBotEnabled: () => true,
  voiceAgentSettings: () => ({ salesRepUserId: "u-racheli", salesRepPhone: "0529999999" }),
}));
const claimed = new Set<string>();
jest.mock("@/lib/rate-limit", () => ({ claimOnce: jest.fn(async (k: string) => (claimed.has(k) ? false : (claimed.add(k), true))) }));
const chain = jest.fn(async (_i: Row) => ({ success: true }));
jest.mock("@/lib/whatsapp-template-chain", () => ({ sendWithTemplateChain: (i: Row) => chain(i) }));
const notifyOwner = jest.fn(async (_p: Row) => undefined);
jest.mock("@/lib/notify-owner", () => ({ notifyOwnerAllDog: (p: Row) => notifyOwner(p) }));
jest.mock("@/lib/alldog/meta-leads/process", () => ({
  createRacheliTask: jest.fn(async (businessId: string, leadId: string, t: Row) => {
    const task = { id: `t${db.tasks.length + 1}`, businessId, relatedEntityType: "LEAD", relatedEntityId: leadId, assigneeUserId: "u-racheli", status: "OPEN", ...t };
    db.tasks.push(task);
    return task;
  }),
}));
jest.mock("@/lib/alldog-bot/wa", () => ({ sendText: jest.fn(), sendTemplateSteps: jest.fn() }));

import { processMetaWatchdog, watchdogDue, META_WATCHDOG_KIND, META_WATCHDOG_MS } from "@/lib/alldog/meta-leads/watchdog";
import { racheliHoursMsBetween } from "@/lib/alldog-bot/meta-rules";
import { META_REP_TOOK_KIND } from "@/lib/alldog-bot/rep";
import { META_AFTER_HOURS_MARKER_KIND } from "@/lib/alldog-bot/meta-conversation";

const H = 60 * 60 * 1000;
// Israel = UTC+2 in December. Sun 6.12.2026 … Sat 12.12.2026.
const il = (ymd: string, hhmm: string) => new Date(`${ymd}T${hhmm}:00+02:00`);
const ENV = { ...process.env };

describe("racheliHoursMsBetween — only Sun–Thu 09:00–19:00, holidays out", () => {
  it("inside one working day", () => {
    expect(racheliHoursMsBetween(il("2026-12-06", "10:00"), il("2026-12-06", "13:00"))).toBe(3 * H);
  });
  it("a night message counts from 09:00 → due at 12:00 the next business day", () => {
    const night = il("2026-12-07", "22:00");
    expect(racheliHoursMsBetween(night, il("2026-12-08", "11:59"))).toBeLessThan(3 * H);
    expect(racheliHoursMsBetween(night, il("2026-12-08", "12:00"))).toBe(3 * H);
  });
  it("Thursday 18:00 → Sunday 11:00 = 1h + 2h (Friday / Shabbat do not count)", () => {
    expect(racheliHoursMsBetween(il("2026-12-10", "18:00"), il("2026-12-13", "11:00"))).toBe(3 * H);
    expect(racheliHoursMsBetween(il("2026-12-11", "08:00"), il("2026-12-12", "23:00"))).toBe(0);
  });
  it("a holiday block is subtracted; overlapping blocks are not subtracted twice; a non-holiday block is ignored", () => {
    const hol = { startAt: il("2026-12-06", "00:00"), endAt: il("2026-12-07", "00:00"), reason: "חג חנוכה" };
    const hol2 = { startAt: il("2026-12-06", "12:00"), endAt: il("2026-12-06", "23:00"), reason: "חג" };
    const meeting = { startAt: il("2026-12-07", "09:00"), endAt: il("2026-12-07", "19:00"), reason: "פגישה" };
    expect(racheliHoursMsBetween(il("2026-12-06", "09:00"), il("2026-12-07", "12:00"), [hol, hol2, meeting])).toBe(3 * H);
  });
  it("end before start → 0", () => {
    expect(racheliHoursMsBetween(il("2026-12-07", "12:00"), il("2026-12-07", "10:00"))).toBe(0);
  });
});

describe("watchdogDue", () => {
  const base = { handoffAt: il("2026-12-07", "09:00"), now: il("2026-12-07", "12:00"), handled: false, alerted: false, test: false };
  it("3 working hours, nobody handled → due", () => expect(watchdogDue(base)).toBe(true));
  it("handled / already alerted / test lead / 2:59 → not due", () => {
    expect(watchdogDue({ ...base, handled: true })).toBe(false);
    expect(watchdogDue({ ...base, alerted: true })).toBe(false);
    expect(watchdogDue({ ...base, test: true })).toBe(false);
    expect(watchdogDue({ ...base, now: new Date(base.now.getTime() - 60_000) })).toBe(false);
  });
  it("META_WATCHDOG_MS = 3h", () => expect(META_WATCHDOG_MS).toBe(3 * H));
});

describe("processMetaWatchdog", () => {
  const NOW = il("2026-12-08", "12:00"); // Tue
  const HANDOFF = il("2026-12-07", "22:00"); // Mon night → due Tue 12:00
  beforeEach(() => {
    seq = 0;
    claimed.clear();
    chain.mockClear();
    notifyOwner.mockClear();
    db.leads = [{ id: "lead-1", businessId: "biz", name: "דנה כהן", phone: "0541234567", stage: "open", createdAt: il("2026-12-07", "20:00"), lastContactedAt: null }];
    db.stages = [{ id: "open", isWon: false, isLost: false }, { id: "lost", isWon: false, isLost: true }];
    db.intakes = [{ id: "i1", businessId: "biz", provider: "meta", leadId: "lead-1", isTest: false, testPhone: false }];
    db.convs = [{ id: "c1", businessId: "biz", phone: "972541234567", leadId: "lead-1", status: "handoff", handoffAt: HANDOFF, lastHumanAt: null }];
    db.msgs = [];
    db.callLogs = [];
    db.tasks = [];
    db.blocks = [];
    db.audit = [];
    process.env = { ...ENV, ALLDOG_META_BOT_RULES_ENABLED: "true" };
    delete process.env.ALLDOG_STAFF_ALERT_FALLBACK_ENABLED;
    delete process.env.ALLDOG_META_WATCHDOG_NOTIFY_OWNER;
  });
  afterAll(() => {
    process.env = ENV;
  });

  it("due → HIGH task for Racheli + WhatsApp to Racheli + the same alert to Or + journal; once per conversation", async () => {
    expect(await processMetaWatchdog(NOW)).toMatchObject({ alerted: 1 });
    expect(db.tasks).toHaveLength(1);
    expect(db.tasks[0]).toMatchObject({ priority: "HIGH", assigneeUserId: "u-racheli", relatedEntityId: "lead-1" });
    expect(db.tasks[0].title).toContain("ליד ממטה לא טופל 3 שעות עבודה");
    expect(chain).toHaveBeenCalledTimes(1);
    expect(chain.mock.calls[0][0]).toMatchObject({ to: "972529999999", templateOnly: true, context: "meta_watchdog" });
    expect(notifyOwner).toHaveBeenCalledTimes(1);
    expect(notifyOwner.mock.calls[0][0].title).toBe(chain.mock.calls[0][0].steps[0].params[0]);
    expect(db.msgs.filter((m) => m.kind === META_WATCHDOG_KIND)).toHaveLength(1);
    expect(db.callLogs.map((c) => c.summary).join("\n")).toContain("נשלחה התראה לרחלי ולאור");
    // A later run (even a day later) → nothing more.
    expect(await processMetaWatchdog(new Date(NOW.getTime() + 24 * H))).toMatchObject({ alerted: 0 });
    expect(chain).toHaveBeenCalledTimes(1);
    expect(db.tasks).toHaveLength(1);
  });

  it("ALLDOG_STAFF_ALERT_FALLBACK_ENABLED=true → staff chain (no petra_alldog_owner_alert) with the lead's problem / area / stage; kept for the webhook", async () => {
    process.env.ALLDOG_STAFF_ALERT_FALLBACK_ENABLED = "true";
    Object.assign(db.leads[0], { problem: "נביחות על אנשים", area: "רמת גן" });
    Object.assign(db.stages[0], { name: "הועבר לנציגה", businessId: "biz" });
    chain.mockResolvedValueOnce({ success: true, messageSid: "wamid.w1" } as never);
    expect(await processMetaWatchdog(NOW)).toMatchObject({ alerted: 1 });
    const steps = chain.mock.calls[0][0].steps as Array<{ name: string; params: string[] }>;
    expect(steps.map((s) => s.name)).toEqual(["petra_staff_alert", "petra_lead_notification", "petra_biz_lead_alert"]);
    expect(steps[0].params).toEqual(["ליד ממטה לא טופל 3 שעות עבודה", "דנה כהן", "0541234567", "נביחות על אנשים", "רמת גן", "הועבר לנציגה"]);
    expect(steps[1].params).toHaveLength(5);
    expect(db.audit).toHaveLength(1);
    expect(db.audit[0]).toMatchObject({ action: "ALLDOG_STAFF_ALERT_SENT", targetId: "wamid.w1" });
    expect(JSON.parse(db.audit[0].metadataJson).maskedWho).toBe("דנה כהן · 054-***-567");
  });

  it("staff flag off → the chain as before (petra_alldog_owner_alert first), nothing kept", async () => {
    await processMetaWatchdog(NOW);
    expect(chain.mock.calls[0][0].steps[0].name).toBe("petra_alldog_owner_alert");
    expect(db.audit).toHaveLength(0);
  });

  it("2:59 working hours (Tue 11:59) → no alert yet", async () => {
    expect(await processMetaWatchdog(il("2026-12-08", "11:59"))).toMatchObject({ alerted: 0 });
  });

  it("ALLDOG_META_WATCHDOG_NOTIFY_OWNER=false → Racheli only", async () => {
    process.env.ALLDOG_META_WATCHDOG_NOTIFY_OWNER = "false";
    await processMetaWatchdog(NOW);
    expect(chain).toHaveBeenCalledTimes(1);
    expect(notifyOwner).not.toHaveBeenCalled();
    expect(db.callLogs.map((c) => c.summary).join("\n")).not.toContain("ולאור");
  });

  it("msg #8 (after hours) does not count as handling → still alerted", async () => {
    db.msgs.push({ id: "m8", conversationId: "c1", role: "system", kind: META_AFTER_HOURS_MARKER_KIND, text: "", createdAt: il("2026-12-07", "22:05") });
    db.msgs.push({ id: "m9", conversationId: "c1", role: "assistant", kind: "meta_fixed", text: "קיבלנו 🙂 הצוות יחזור אליכם ביום העסקים הבא.", createdAt: il("2026-12-07", "22:05") });
    expect(await processMetaWatchdog(NOW)).toMatchObject({ alerted: 1 });
  });

  it.each([
    ["a rep wrote in WhatsApp after the handoff", () => (db.convs[0].lastHumanAt = il("2026-12-08", "09:30"))],
    ["\"אני מטפלת\" was clicked", () => db.msgs.push({ id: "mt", conversationId: "c1", role: "system", kind: META_REP_TOOK_KIND, text: "רחלי" })],
    ["an answered call was logged after the handoff", () => db.callLogs.push({ id: "cl", leadId: "lead-1", type: "call", summary: "[paycall-answered] שיחה 3 דק'", createdAt: il("2026-12-08", "09:10") })],
    ["a test lead", () => (db.intakes[0].testPhone = true)],
    ["not a Meta lead", () => (db.intakes = [])],
    ["a closed Meta lead", () => (db.leads[0].stage = "lost")],
    ["the customer asked to stop (not in handoff)", () => (db.convs[0].status = "stopped")],
  ])("%s → no alert", async (_label, setup) => {
    setup();
    expect(await processMetaWatchdog(NOW)).toMatchObject({ alerted: 0 });
    expect(chain).not.toHaveBeenCalled();
    expect(notifyOwner).not.toHaveBeenCalled();
    expect(db.tasks).toHaveLength(0);
  });

  it("an answered call BEFORE the handoff does not count", async () => {
    db.callLogs.push({ id: "cl", leadId: "lead-1", type: "call", summary: "שיחה נענתה", createdAt: il("2026-12-07", "21:00") });
    expect(await processMetaWatchdog(NOW)).toMatchObject({ alerted: 1 });
  });

  it("flag off → disabled, nothing read or sent", async () => {
    delete process.env.ALLDOG_META_BOT_RULES_ENABLED;
    expect(await processMetaWatchdog(NOW)).toMatchObject({ skipped: "disabled", alerted: 0 });
    expect(chain).not.toHaveBeenCalled();
  });

  it("outside Racheli's hours (Friday) → nothing", async () => {
    expect(await processMetaWatchdog(il("2026-12-11", "12:00"))).toMatchObject({ skipped: "outside_hours" });
  });
});
