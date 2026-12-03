jest.mock("@/lib/prisma", () => ({ __esModule: true, default: { $queryRawUnsafe: jest.fn() } }));
import prisma from "@/lib/prisma";
import { expandShortIds, isShortIdCandidate, shortIdTable } from "@/lib/mcp/short-ids";

const q = (prisma as unknown as { $queryRawUnsafe: jest.Mock }).$queryRawUnsafe;
const FULL = "ecb29fbc-f1d1-414d-b1c6-dc610aed09d4";

describe("MCP short ids (גבעת הכלבים 3/12/2026)", () => {
  beforeEach(() => q.mockReset());

  it("recognises short ids, not full uuids or names", () => {
    expect(isShortIdCandidate("ecb29fbc")).toBe(true);
    expect(isShortIdCandidate("E20C7160")).toBe(true);
    expect(isShortIdCandidate(FULL)).toBe(false);
    expect(isShortIdCandidate("רקסי")).toBe(false);
    expect(isShortIdCandidate("1234")).toBe(false);
    expect(shortIdTable("order_id")).toBe("Order");
    expect(shortIdTable("ticket_id")).toBeNull();
    expect(shortIdTable("__proto__")).toBeNull();
  });

  it("expands a unique match within the business", async () => {
    q.mockResolvedValueOnce([{ id: FULL }]);
    const out = await expandShortIds("biz-1", { order_id: "ecb29fbc", dry_run: true });
    expect(out).toEqual({ order_id: FULL, dry_run: true });
    expect(q.mock.calls[0][1]).toBe("biz-1");
  });

  it("leaves the value when nothing or more than one matches, or the lookup fails", async () => {
    q.mockResolvedValueOnce([]);
    expect(await expandShortIds("b", { stay_id: "8795031e" })).toEqual({ stay_id: "8795031e" });
    q.mockResolvedValueOnce([{ id: "a" }, { id: "b" }]);
    expect(await expandShortIds("b", { customer_id: "aaaaaaaa" })).toEqual({ customer_id: "aaaaaaaa" });
    q.mockRejectedValueOnce(new Error("db"));
    expect(await expandShortIds("b", { pet_id: "bbbbbbbb" })).toEqual({ pet_id: "bbbbbbbb" });
  });

  it("does not touch full ids or unknown arguments", async () => {
    const args = { order_id: FULL, ticket_id: "abcdef12", note: "ecb29fbc" };
    expect(await expandShortIds("b", args)).toEqual(args);
    expect(q).not.toHaveBeenCalled();
  });
});
