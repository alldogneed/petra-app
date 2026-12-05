/**
 * AllDog part 3 — "אני מטפלת" (rep.ts takeConversation + the view's canTake/takenBy).
 * Prisma is an in-memory store; the Meta-lead check (meta-conversation.ts) runs for real.
 */
type Row = Record<string, any>;
const store = { leads: [] as Row[], intakes: [] as Row[], convs: [] as Row[], msgs: [] as Row[], tasks: [] as Row[], callLogs: [] as string[] };

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (v && typeof v === "object" && !(v instanceof Date)) {
      if ("in" in v) return v.in.includes(row[k]);
      if ("not" in v) return row[k] !== v.not;
      return true;
    }
    return row[k] === v;
  });
}
function table(rows: () => Row[]) {
  return {
    findFirst: jest.fn(async ({ where }: Row = {}) => rows().find((r) => matches(r, where)) ?? null),
    findMany: jest.fn(async ({ where }: Row = {}) => rows().filter((r) => matches(r, where))),
    create: jest.fn(async ({ data }: Row) => {
      const r = { id: `r${rows().length + 1}`, createdAt: new Date(), ...data };
      rows().push(r);
      return r;
    }),
    updateMany: jest.fn(async ({ where, data }: Row) => {
      const hits = rows().filter((r) => matches(r, where));
      hits.forEach((r) => Object.assign(r, data));
      return { count: hits.length };
    }),
  };
}
const mockPrisma: Row = {
  lead: table(() => store.leads),
  leadIntake: table(() => store.intakes),
  waBotConversation: table(() => store.convs),
  waBotMessage: table(() => store.msgs),
  task: table(() => store.tasks),
  leadStage: { findMany: jest.fn(async () => []), findFirst: jest.fn(async () => ({ isWon: false, isLost: false })) },
  availabilityBlock: { findMany: jest.fn(async () => []) },
};
jest.mock("@/lib/prisma", () => ({ __esModule: true, default: mockPrisma, prisma: mockPrisma }));
jest.mock("@/lib/alldog/config", () => ({ allDogBusinessId: () => "biz", isWaBotEnabled: () => true }));
jest.mock("@/lib/rate-limit", () => ({ claimOnce: jest.fn(async () => true) }));
jest.mock("@/lib/alldog-bot/wa", () => ({ sendText: jest.fn() }));
jest.mock("@/lib/alldog-bot/images", () => ({ mediaRefsFor: jest.fn(async () => new Map()) }));
jest.mock("@/lib/alldog/leads", () => ({
  ...jest.requireActual("@/lib/alldog/leads"),
  addLeadCallLog: jest.fn(async (_id: string, text: string) => store.callLogs.push(text)),
}));

import { getBotConversationForLead, resumeBot, takeConversation, META_REP_TOOK_KIND } from "@/lib/alldog-bot/rep";
import { META_FIRST_KINDS } from "@/lib/alldog/meta-leads/first-message";
import { ServiceError } from "@/services/types";

const ENV = { ...process.env };
const RACHELI = { userId: "u-racheli", name: "רחלי" };

beforeEach(() => {
  store.leads = [{ id: "lead-1", businessId: "biz", phone: "0541234567", stage: "s1", createdAt: new Date() }];
  store.intakes = [{ id: "i1", businessId: "biz", provider: "meta", leadId: "lead-1" }];
  store.convs = [{ id: "c1", businessId: "biz", phone: "972541234567", leadId: "lead-1", status: "active", lastInboundAt: null, handoffAt: null, lastHumanAt: null }];
  store.msgs = [{ id: "m1", conversationId: "c1", role: "system", kind: META_FIRST_KINDS.pending, text: JSON.stringify({ leadId: "lead-1", intakeId: "i1" }), createdAt: new Date() }];
  store.tasks = [
    { id: "t1", businessId: "biz", relatedEntityType: "LEAD", relatedEntityId: "lead-1", status: "OPEN", assigneeUserId: null },
    { id: "t2", businessId: "biz", relatedEntityType: "LEAD", relatedEntityId: "lead-1", status: "COMPLETED", assigneeUserId: null },
    { id: "t3", businessId: "biz", relatedEntityType: "LEAD", relatedEntityId: "other", status: "OPEN", assigneeUserId: null },
  ];
  store.callLogs = [];
  process.env = { ...ENV, ALLDOG_META_BOT_RULES_ENABLED: "true" };
});
afterAll(() => {
  process.env = ENV;
});

describe("\"אני מטפלת\" (part 3)", () => {
  it("handoff + first message cancelled + open lead tasks to the clicker + journal; nothing sent", async () => {
    const { sendText } = jest.requireMock("@/lib/alldog-bot/wa");
    await takeConversation("biz", "lead-1", RACHELI);
    expect(store.convs[0].status).toBe("handoff");
    expect(store.convs[0].handoffAt).toBeInstanceOf(Date);
    expect(store.msgs[0].kind).toBe(META_FIRST_KINDS.skipped);
    expect(JSON.parse(store.msgs[0].text)).toMatchObject({ reason: "rep_took", intakeId: "i1" });
    expect(store.tasks.map((t) => t.assigneeUserId)).toEqual(["u-racheli", null, null]);
    expect(store.callLogs).toHaveLength(1);
    expect(store.callLogs[0]).toContain("רחלי לחצה \"אני מטפלת\"");
    expect(store.callLogs[0]).toContain("ההודעה הראשונה שחיכתה לשליחה בוטלה");
    expect(store.callLogs[0]).toContain("1 משימות פתוחות הועברו אליה");
    expect(sendText).not.toHaveBeenCalled();
  });

  it("second click changes nothing (no second journal line, tasks stay with the first rep)", async () => {
    await takeConversation("biz", "lead-1", RACHELI);
    await takeConversation("biz", "lead-1", { userId: "u-other", name: "אחרת" });
    expect(store.callLogs).toHaveLength(1);
    expect(store.tasks[0].assigneeUserId).toBe("u-racheli");
    expect(store.msgs.filter((m) => m.kind === META_REP_TOOK_KIND)).toHaveLength(1);
  });

  it("view: button before, \"בטיפול של רחלי\" after, no auto-resume time for a Meta conversation", async () => {
    let view = await getBotConversationForLead("biz", "lead-1");
    expect(view).toMatchObject({ canTake: true, takenBy: null });
    await takeConversation("biz", "lead-1", RACHELI);
    view = await getBotConversationForLead("biz", "lead-1");
    expect(view).toMatchObject({ status: "handoff", canTake: false, takenBy: "רחלי", autoResumeAt: null });
    expect(view!.messages.some((m) => m.kind === META_REP_TOOK_KIND)).toBe(false); // system rows stay hidden
  });

  it("take → \"החזר לבוט\" → the bot answers again and the button is back (no stale \"taken\" state)", async () => {
    await takeConversation("biz", "lead-1", RACHELI);
    await resumeBot("biz", "lead-1");
    expect(store.convs[0].status).toBe("active");
    expect(await getBotConversationForLead("biz", "lead-1")).toMatchObject({ canTake: true, takenBy: null });
    await takeConversation("biz", "lead-1", { userId: "u-other", name: "אחרת" });
    expect(await getBotConversationForLead("biz", "lead-1")).toMatchObject({ status: "handoff", takenBy: "אחרת" });
  });

  it("merged lead (old source, Meta intake linked) → allowed", async () => {
    store.leads[0].source = "וואטסאפ · בוט";
    await takeConversation("biz", "lead-1", RACHELI);
    expect(store.convs[0].status).toBe("handoff");
  });

  it("flag off → no button, take refused, nothing changes", async () => {
    delete process.env.ALLDOG_META_BOT_RULES_ENABLED;
    expect(await getBotConversationForLead("biz", "lead-1")).toMatchObject({ canTake: false, takenBy: null });
    await expect(takeConversation("biz", "lead-1", RACHELI)).rejects.toBeInstanceOf(ServiceError);
    expect(store.convs[0].status).toBe("active");
    expect(store.msgs[0].kind).toBe(META_FIRST_KINDS.pending);
    expect(store.callLogs).toHaveLength(0);
  });

  it("not a Meta lead → no button, refused", async () => {
    store.intakes = [];
    expect(await getBotConversationForLead("biz", "lead-1")).toMatchObject({ canTake: false });
    await expect(takeConversation("biz", "lead-1", RACHELI)).rejects.toBeInstanceOf(ServiceError);
    expect(store.convs[0].status).toBe("active");
  });

  it("customer asked to stop → no button, refused, stays stopped", async () => {
    store.convs[0].status = "stopped";
    expect(await getBotConversationForLead("biz", "lead-1")).toMatchObject({ canTake: false });
    await expect(takeConversation("biz", "lead-1", RACHELI)).rejects.toBeInstanceOf(ServiceError);
    expect(store.convs[0].status).toBe("stopped");
  });

  it("another business's lead → not found", async () => {
    await expect(takeConversation("biz-other", "lead-1", RACHELI)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
