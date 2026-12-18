import { reopenOnManualChange } from "@/lib/subscription-access";

const NOW = new Date("2026-12-17T09:00:00Z");
const day = 86_400_000;
const expiredShahar = {
  tier: "pro",
  subscriptionStatus: "expired",
  subscriptionEndsAt: new Date("2026-10-19T21:00:00Z"),
  cardcomRecurringId: "20009",
};

describe("reopenOnManualChange", () => {
  it("reopens an expired business when the owner sets a paid tier (the 17.12 case)", () => {
    const r = reopenOnManualChange(expiredShahar, { tier: "pro" }, NOW);
    expect(r).not.toBeNull();
    expect(r!.subscriptionStatus).toBe("active");
    expect(r!.subscriptionEndsAt.getTime()).toBe(NOW.getTime() + 30 * day);
  });

  it("uses the end date the owner set", () => {
    const until = new Date("2027-01-17T21:59:59Z");
    const r = reopenOnManualChange(expiredShahar, { tier: "pro", subscriptionEndsAt: until }, NOW);
    expect(r).toEqual({ subscriptionStatus: "active", subscriptionEndsAt: until });
  });

  it("reopens on a future end date alone", () => {
    const until = new Date("2027-01-17T21:59:59Z");
    expect(reopenOnManualChange(expiredShahar, { subscriptionEndsAt: until }, NOW)?.subscriptionStatus).toBe("active");
  });

  it("does nothing for a past end date alone (expiring on purpose)", () => {
    expect(reopenOnManualChange(expiredShahar, { subscriptionEndsAt: new Date(NOW.getTime() - day) }, NOW)).toBeNull();
  });

  it("does nothing when moving to free", () => {
    expect(reopenOnManualChange(expiredShahar, { tier: "free" }, NOW)).toBeNull();
  });

  it("leaves a healthy active subscription untouched", () => {
    const active = { tier: "basic", subscriptionStatus: "active", subscriptionEndsAt: new Date(NOW.getTime() + 10 * day), cardcomRecurringId: "1" };
    expect(reopenOnManualChange(active, { tier: "pro" }, NOW)).toBeNull();
  });

  it("keeps access for a recurring business still inside its grace window", () => {
    const grace = { tier: "pro", subscriptionStatus: "active", subscriptionEndsAt: new Date(NOW.getTime() - 3 * day), cardcomRecurringId: "1" };
    expect(reopenOnManualChange(grace, { tier: "pro" }, NOW)).toBeNull();
  });

  it("never reopens a customer who asked to cancel", () => {
    const cancelling = { ...expiredShahar, subscriptionStatus: "cancel_pending" };
    expect(reopenOnManualChange(cancelling, { tier: "pro" }, NOW)).toBeNull();
  });
});
