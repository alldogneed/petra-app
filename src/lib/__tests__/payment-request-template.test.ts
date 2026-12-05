import { allowedPaymentLinks, itemsLabel, paymentRequestParams, templateParam } from "@/lib/payment-request-template";

describe("payment request template (order dialog → Petra's number)", () => {
  it("uses the order's product links, never a client link when they exist", () => {
    expect(allowedPaymentLinks(["https://pay.grow.link/a", "https://pay.grow.link/a", null], "https://evil.example/x"))
      .toEqual(["https://pay.grow.link/a"]);
  });
  it("accepts only a Stripe checkout link from the client when the order has none", () => {
    expect(allowedPaymentLinks([], "https://checkout.stripe.com/c/pay/cs_test_1")).toEqual(["https://checkout.stripe.com/c/pay/cs_test_1"]);
    expect(allowedPaymentLinks([], "https://evil.example/checkout.stripe.com")).toEqual([]);
    expect(allowedPaymentLinks([], "http://checkout.stripe.com/x")).toEqual([]);
    expect(allowedPaymentLinks(["", "javascript:alert(1)"], undefined)).toEqual([]);
  });
  it("caps product links at 3", () => {
    expect(allowedPaymentLinks(["https://a.co/1", "https://a.co/2", "https://a.co/3", "https://a.co/4"], null)).toHaveLength(3);
  });
  it("cleans params Meta would reject", () => {
    expect(templateParam("שם\nעם   רווחים\t")).toBe("שם עם רווחים");
    expect(templateParam("x".repeat(100), 10)).toHaveLength(10);
  });
  it("builds the 5 params of petra_payment_request", () => {
    const p = paymentRequestParams({
      customerName: "דנה",
      lines: [{ name: "מפגש אבחון" }, { name: "מפגש אבחון" }, { name: "תוספת נסיעות" }],
      totalLabel: "‏350 ₪",
      links: ["https://pay.grow.link/a", "https://pay.grow.link/b"],
      phone: "050-1234567",
    });
    expect(p).toEqual(["דנה", "מפגש אבחון, תוספת נסיעות", "‏350 ₪", "https://pay.grow.link/a | https://pay.grow.link/b", "050-1234567"]);
    expect(itemsLabel([])).toBe("ההזמנה");
  });
});
