import { stayNights, isDayStay, stayBillingUnits, pickDayStayPriceItem, resizeStayLines } from "@/lib/stay-billing";
import { computeStayBilling, stayOrderAmount } from "@/lib/stay-billing";

describe("computeStayBilling", () => {
  it("no order → total and balance null, payments still counted", () => {
    const r = computeStayBilling(["s1"], [], [{ id: "p1", amount: 100, status: "paid", orderId: null, boardingStayId: "s1" }]);
    expect(r.s1).toEqual({ orderId: null, orderCount: 0, total: null, paid: 100, pending: 0, balance: null });
  });
  it("counts a payment linked both ways once and skips cancelled orders", () => {
    const r = computeStayBilling(
      ["s1"],
      [
        { id: "o2", total: 500, status: "confirmed", relatedEntityId: "s1" },
        { id: "o1", total: 999, status: "cancelled", relatedEntityId: "s1" },
      ],
      [
        { id: "p1", amount: 200, status: "paid", orderId: "o2", boardingStayId: "s1" },
        { id: "p2", amount: 50, status: "pending", orderId: "o2", boardingStayId: null },
        { id: "p3", amount: 70, status: "canceled", orderId: "o2", boardingStayId: null },
        { id: "p4", amount: 30, status: "paid", orderId: "oX", boardingStayId: "s2" },
      ]
    );
    expect(r.s1).toEqual({ orderId: "o2", orderCount: 1, total: 500, paid: 200, pending: 50, balance: 300 });
  });
  it("balance never below zero", () => {
    const r = computeStayBilling(["s1"], [{ id: "o", total: 100, status: "completed", relatedEntityId: "s1" }],
      [{ id: "p", amount: 150, status: "paid", orderId: "o", boardingStayId: null }]);
    expect(r.s1.balance).toBe(0);
  });
});

describe("stayOrderAmount", () => {
  it("nights × price × dogs", () => {
    expect(stayOrderAmount(3, 120, 2)).toBe(720);
    expect(stayOrderAmount(0, 120)).toBe(0);
  });
});


describe("same-day stays + order resize (גבעת הכלבים 29/11/2026)", () => {
  it("counts Israel nights; a same-day stay is 1 billable day", () => {
    expect(stayNights("2026-12-01T06:00:00Z", "2026-12-01T13:00:00Z")).toBe(0);
    expect(isDayStay("2026-12-01T06:00:00Z", "2026-12-01T13:00:00Z")).toBe(true);
    expect(stayBillingUnits("2026-12-01T06:00:00Z", "2026-12-01T13:00:00Z")).toBe(1);
    expect(stayNights("2026-11-30T06:00:00Z", "2027-02-12T15:00:00Z")).toBe(74);
    expect(stayBillingUnits("2026-11-30T06:00:00Z", null)).toBeNull();
    // 23:30 UTC on 30/11 is already 1/12 in Israel
    expect(stayNights("2026-11-30T23:30:00Z", "2026-12-01T15:00:00Z")).toBe(0);
  });

  it("picks the settling-in day item from the price list", () => {
    const items = [
      { id: "a", name: "דיי קר", category: "פנסיון", unit: "per_day", basePrice: 80 },
      { id: "b", name: "פנסיון 1 כלב", category: "פנסיון", unit: "per_session", basePrice: 130 },
      { id: "c", name: "יום הרגלה", category: "פנסיון", unit: "per_session", basePrice: 130 },
    ];
    expect(pickDayStayPriceItem(items)?.id).toBe("c");
    expect(pickDayStayPriceItem(items.filter((i) => i.id !== "c"))?.id).toBe("a");
    expect(pickDayStayPriceItem([{ id: "x", name: "אילוף", category: "אילוף", unit: "per_day", basePrice: 1 }])).toBeNull();
  });

  it("scales the stay line and leaves add-ons", () => {
    const lines = [
      { name: "פנסיון – צ'ואי", unit: "per_night", quantity: 61, unitPrice: 120 },
      { name: "וטרינר", unit: "per_unit", quantity: 1, unitPrice: 200 },
    ];
    const r = resizeStayLines(lines, 61, 74);
    expect(r.matched).toBe(true);
    expect(r.lines.map((l) => l.quantity)).toEqual([74, 1]);
    // two dogs on one order: 2 × nights
    expect(resizeStayLines([{ name: "פנסיון 2 כלבים", unit: "per_session", quantity: 10, unitPrice: 110 }], 5, 7).lines[0].quantity).toBe(14);
    // from a 1-night stay a quantity of 2 is ambiguous (extra night or 2 dogs) → manual
    expect(resizeStayLines([{ name: "פנסיון", unit: "per_night", quantity: 2, unitPrice: 130 }], 1, 3).matched).toBe(false);
    expect(resizeStayLines([{ name: "יום הרגלה", unit: "יום", quantity: 1, unitPrice: 130 }], 1, 3).lines[0].quantity).toBe(3);
    // nothing recognisable → manual
    expect(resizeStayLines([{ name: "חבילה", unit: "per_unit", quantity: 1, unitPrice: 900 }], 5, 7).matched).toBe(false);
  });
});
