/** Or (5.12.2026): "#reset" from the test phone closes that phone's active lead as "לא רלוונטי". */
const findLeadByPhone = jest.fn();
const addLeadCallLog = jest.fn(async () => ({}));
jest.mock("@/lib/alldog/leads", () => ({
  findLeadByPhone: (...a: unknown[]) => findLeadByPhone(...a),
  addLeadCallLog: (...a: unknown[]) => (addLeadCallLog as any)(...a),
}));
const updateLead = jest.fn(async () => ({}));
jest.mock("@/services/clients", () => ({ updateLead: (...a: unknown[]) => (updateLead as any)(...a) }));
const stages = [
  { id: "st-lost-other", name: "אבד", isLost: true, sortOrder: 6 },
  { id: "st-not-relevant", name: "לא רלוונטי", isLost: true, sortOrder: 7 },
];
const mockPrisma = {
  leadStage: {
    findFirst: jest.fn(async ({ where }: any) => stages.find((s) => s.isLost === where.isLost && (!where.name || s.name === where.name)) ?? null),
  },
  lead: { findFirst: jest.fn(async () => ({ stage: "st-new" })) },
  task: { updateMany: jest.fn(async () => ({ count: 2 })) },
};
jest.mock("@/lib/prisma", () => ({ __esModule: true, default: mockPrisma }));

import { closeTestLeadOnReset, RESET_NOTE } from "@/lib/alldog-bot/reset-lead";

beforeEach(() => jest.clearAllMocks());

describe("closeTestLeadOnReset", () => {
  it("test phone with an active lead → lost stage \"לא רלוונטי\", note, open tasks canceled", async () => {
    findLeadByPhone.mockResolvedValueOnce({ id: "lead1" });
    const r = await closeTestLeadOnReset("biz", "972542560964");
    expect(r).toEqual({ status: "closed", leadId: "lead1", tasksCanceled: 2 });
    expect(updateLead).toHaveBeenCalledWith("biz", mockPrisma, "lead1", {
      stage: "st-not-relevant",
      lostReasonCode: "NOT_RELEVANT",
      lostReasonText: RESET_NOTE,
      previousStageId: "st-new",
    });
    expect(mockPrisma.task.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ businessId: "biz", relatedEntityId: "lead1" }), data: { status: "CANCELED" } }));
    expect((addLeadCallLog.mock.calls[0] as unknown[])[1]).toContain("reset בדיקה");
  });

  it("any other phone → nothing touched", async () => {
    expect(await closeTestLeadOnReset("biz", "972541234567")).toEqual({ status: "not_test_phone" });
    expect(findLeadByPhone).not.toHaveBeenCalled();
    expect(updateLead).not.toHaveBeenCalled();
  });

  it("no active lead (already closed) → nothing touched", async () => {
    findLeadByPhone.mockResolvedValueOnce(null);
    expect(await closeTestLeadOnReset("biz", "0542560964")).toEqual({ status: "no_lead" });
    expect(updateLead).not.toHaveBeenCalled();
    expect(mockPrisma.task.updateMany).not.toHaveBeenCalled();
  });

  it("no \"לא רלוונטי\" stage → falls back to another lost stage", async () => {
    stages.splice(1, 1);
    findLeadByPhone.mockResolvedValueOnce({ id: "lead2" });
    await closeTestLeadOnReset("biz", "+972-54-256-0964");
    expect((updateLead.mock.calls[0] as unknown[])[3]).toMatchObject({ stage: "st-lost-other" });
  });
});
