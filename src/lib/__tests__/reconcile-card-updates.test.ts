/**
 * reconcileCardUpdates: a card update that started and never finished is either
 * applied (Cardcom confirms the card) or closed with one reminder to the customer.
 */
const events: any[] = [];
const systemMessages: any[] = [];
const NOW = new Date("2026-12-17T00:00:00Z");
const business = { id: "biz1", name: "שחר", tier: "pro", subscriptionStatus: "active" };

jest.mock("@/lib/prisma", () => {
  const db = {
    subscriptionEvent: {
      findMany: jest.fn(async () => events.filter((e) => e.eventType === "card_update_started")),
      count: jest.fn(async ({ where }: any) =>
        events.filter((e) =>
          (where.lowprofileCode ? e.lowprofileCode === where.lowprofileCode : true) &&
          (where.businessId ? e.businessId === where.businessId : true) &&
          (where.eventType?.in ? where.eventType.in.includes(e.eventType) : e.eventType === where.eventType) &&
          (where.createdAt?.gt ? e.createdAt > where.createdAt.gt : true)
        ).length),
      create: jest.fn(async ({ data }: any) => { events.push({ ...data, createdAt: NOW }); return data; }),
    },
    business: { findUnique: jest.fn(async () => business) },
    systemMessage: { create: jest.fn(async ({ data }: any) => { systemMessages.push(data); return data; }) },
    businessUser: { findMany: jest.fn(async () => [{ user: { email: "owner@example.com", name: "שחר" } }]) },
  };
  return { __esModule: true, default: db, prisma: db };
});
const reminder = jest.fn(async () => undefined);
jest.mock("@/lib/email", () => ({ sendEmail: jest.fn(async () => undefined), sendCardUpdateReminderEmail: (...a: any[]) => (reminder as any)(...a) }));
const verify = jest.fn();
jest.mock("@/lib/cardcom-activation", () => ({
  CARDCOM_NOT_FOUND_CODE: "5096",
  verifyLowProfile: (...a: any[]) => verify(...a),
  safeEncryptCardcomToken: () => null,
}));

import { reconcileCardUpdates } from "@/lib/cardcom-card-update";

beforeEach(() => { events.length = 0; systemMessages.length = 0; reminder.mockClear(); verify.mockReset(); });

it("closes an unfinished update after a day and reminds the customer once", async () => {
  events.push({ businessId: "biz1", eventType: "card_update_started", lowprofileCode: "lp1", createdAt: new Date(NOW.getTime() - 30 * 3600_000) });
  verify.mockResolvedValue({ ok: false, responseCode: "5096", dealResponse: "", description: "not found" });

  const out = await reconcileCardUpdates(NOW);
  expect(out).toEqual([expect.objectContaining({ outcome: "abandoned", reminded: true })]);
  expect(systemMessages).toHaveLength(1);
  expect(reminder).toHaveBeenCalledTimes(1);
  expect(events.filter((e) => e.eventType === "card_update_abandoned")).toHaveLength(1);

  // Next day's run: already closed — no second reminder.
  const again = await reconcileCardUpdates(NOW);
  expect(again).toEqual([]);
  expect(reminder).toHaveBeenCalledTimes(1);
});

it("waits while a recent session is still unconfirmed", async () => {
  events.push({ businessId: "biz1", eventType: "card_update_started", lowprofileCode: "lp2", createdAt: new Date(NOW.getTime() - 3 * 3600_000) });
  verify.mockResolvedValue({ ok: false, responseCode: "1", dealResponse: "", description: "pending" });
  const out = await reconcileCardUpdates(NOW);
  expect(out[0].outcome).toBe("still_pending");
  expect(reminder).not.toHaveBeenCalled();
});

it("does not remind when the customer already opened a newer session", async () => {
  events.push({ businessId: "biz1", eventType: "card_update_started", lowprofileCode: "old", createdAt: new Date(NOW.getTime() - 40 * 3600_000) });
  events.push({ businessId: "biz1", eventType: "card_update_started", lowprofileCode: "new", createdAt: new Date(NOW.getTime() - 3 * 3600_000) });
  verify.mockResolvedValue({ ok: false, responseCode: "1", dealResponse: "", description: "pending" });
  const out = await reconcileCardUpdates(NOW);
  expect(out.find((o) => o.lowProfileCode === "old")?.outcome).toBe("superseded");
  expect(reminder).not.toHaveBeenCalled();
});
