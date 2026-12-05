/**
 * Or, 5.12.2026 (stage 2 on a Saturday): a phone in ALLDOG_META_TEST_PHONES gets the Meta first message
 * even on Shabbat / at night; every other phone keeps the quiet-hours deferral exactly as before.
 */
type Row = Record<string, any>;
const rows: Row[] = [];
const mockPrisma: Row = {
  waBotConversation: {
    findUnique: jest.fn(async ({ where }: Row) => (where.id ? { id: "c1", businessId: "biz", phone: where.id === "c1" ? "972542560964" : "972541234567", status: "active", lastInboundAt: null } : null)),
    upsert: jest.fn(async () => ({ id: "c1" })),
  },
  waBotMessage: {
    findFirst: jest.fn(async () => null),
    create: jest.fn(async ({ data }: Row) => {
      rows.push({ id: `m${rows.length + 1}`, ...data });
      return rows[rows.length - 1];
    }),
    updateMany: jest.fn(async () => ({ count: 1 })),
    findUnique: jest.fn(async ({ where }: Row) => rows.find((r) => r.id === where.id) ?? null),
    update: jest.fn(async ({ where, data }: Row) => Object.assign(rows.find((r) => r.id === where.id)!, data)),
  },
  lead: { findFirst: jest.fn(async () => ({ id: "L1", stage: "stage-new", firstBotMessageAt: null })), update: jest.fn(async () => ({})) },
  leadStage: { findFirst: jest.fn(async () => ({ isWon: false, isLost: false })) },
  callLog: { findMany: jest.fn(async () => []) },
};
jest.mock("@/lib/prisma", () => ({ __esModule: true, default: mockPrisma }));
jest.mock("@/lib/alldog/config", () => ({ allDogBusinessId: () => "biz" }));
jest.mock("@/lib/alldog/holidays", () => ({ holidayBlocks: jest.fn(async () => []) }));
jest.mock("@/lib/alldog/leads", () => ({ addLeadCallLog: jest.fn(async () => undefined) }));
jest.mock("@/lib/paycall", () => ({ getCalls: jest.fn(async () => []) }));
const sendTemplateSteps = jest.fn(async (_p: string, steps: Row[]) => ({ step: steps[0], wamid: "wamid.1", fellBackFrom: [] }));
jest.mock("@/lib/alldog-bot/wa", () => ({ sendTemplateSteps: (p: string, s: Row[]) => sendTemplateSteps(p, s) }));

import { israelInstant } from "@/lib/alldog/time";
import { scheduleMetaFirstMessage, sendMetaFirstMessage } from "@/lib/alldog/meta-leads/first-message";
import { isMetaTestPhone } from "@/lib/alldog/meta-leads/process-rules";

const ENV = { ...process.env };
const SATURDAY = israelInstant("2026-12-05", "11:00");

beforeEach(() => {
  rows.length = 0;
  sendTemplateSteps.mockClear();
  process.env = {
    ...ENV,
    ALLDOG_META_LEADS_ENABLED: "true",
    ALLDOG_META_LEADS_WA_ENABLED: "true",
    ALLDOG_WA_TOKEN: "x",
    ALLDOG_WA_PHONE_NUMBER_ID: "y",
    ALLDOG_META_TEST_PHONES: "+972500000000,+972542560964",
  };
  jest.useFakeTimers({ now: SATURDAY, doNotFake: ["nextTick", "setImmediate", "setTimeout", "setInterval", "queueMicrotask"] });
});
afterEach(() => jest.useRealTimers());
afterAll(() => {
  process.env = ENV;
});

const input = (mobile: string) => ({
  businessId: "biz",
  leadId: "L1",
  intakeId: `i-${mobile}`,
  waId: `972${mobile.slice(1)}`,
  mobile,
  firstName: "אור",
  problem: "נביחות",
  test: true,
  processedAt: SATURDAY,
});

describe("test phone list", () => {
  it.each([["0542560964"], ["972542560964"], ["+972542560964"], ["054-256-0964"], ["0500000000"]])("%s is a test phone", (p) => {
    expect(isMetaTestPhone(p)).toBe(true);
  });
  it("a regular phone is not; empty list → nobody", () => {
    expect(isMetaTestPhone("0541234567")).toBe(false);
    delete process.env.ALLDOG_META_TEST_PHONES;
    expect(isMetaTestPhone("0542560964")).toBe(false);
  });
});

describe("Shabbat", () => {
  it("test phone: scheduled for now and sent on Saturday", async () => {
    const s = await scheduleMetaFirstMessage(input("0542560964"));
    expect(s.status).toBe("scheduled");
    expect(s.sendAt!.getTime()).toBe(SATURDAY.getTime());
    const r = await sendMetaFirstMessage(rows[0].id, SATURDAY);
    expect(r.status).toBe("sent");
    expect(sendTemplateSteps).toHaveBeenCalledTimes(1);
  });

  it("regular phone: deferred to after Shabbat, nothing sent", async () => {
    const s = await scheduleMetaFirstMessage(input("0541234567"));
    expect(s.status).toBe("scheduled");
    expect(s.sendAt!.getTime()).toBeGreaterThan(israelInstant("2026-12-05", "16:00").getTime());
    // Even when the row is picked up early it is pushed back, not sent.
    const r = await sendMetaFirstMessage(rows[0].id, SATURDAY);
    expect(r.status).toBe("deferred");
    expect(sendTemplateSteps).not.toHaveBeenCalled();
  });
});
