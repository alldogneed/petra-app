/** Or (5.12.2026): cron config snapshot + stored daily token check + alert when Meta refuses the check. */
const auditRows: Array<Record<string, any>> = [];
const mockPrisma = {
  auditLog: {
    create: jest.fn(async ({ data }: any) => {
      auditRows.push({ ...data, timestamp: new Date(Date.now() + auditRows.length) });
      return data;
    }),
    findFirst: jest.fn(async () => [...auditRows].sort((a, b) => b.timestamp - a.timestamp)[0] ?? null),
  },
};
jest.mock("@/lib/prisma", () => ({ __esModule: true, default: mockPrisma }));
const claimOnce = jest.fn(async () => true);
jest.mock("@/lib/rate-limit", () => ({ claimOnce: (...a: unknown[]) => (claimOnce as any)(...a), releaseClaim: jest.fn() }));
const alertAllDogFailure = jest.fn(async () => true);
jest.mock("@/lib/alldog/failure-alerts", () => ({ alertAllDogFailure: (...a: unknown[]) => (alertAllDogFailure as any)(...a) }));
jest.mock("@/lib/alldog/config", () => ({ allDogBusinessId: () => "biz", isWaBotEnabled: () => true }));

import { dailyTokenCheck } from "@/lib/alldog/meta-leads/poll";
import { expiryFields, metaCronConfig, testPhoneTails } from "@/lib/alldog/meta-leads/cron-config";

const cfg = { token: "TOKEN-NOT-REAL", formId: "f", businessId: "biz", version: "v23.0" };
const now = new Date("2026-12-05T14:46:00Z");
const json = (status: number, body: unknown) => jest.fn(async () => ({ ok: status < 400, status, json: async () => body })) as any;
const ENV = { ...process.env };

beforeEach(() => {
  auditRows.length = 0;
  jest.clearAllMocks();
  process.env = { ...ENV, ALLDOG_META_TEST_PHONES: "+972500000000, 0542560964", ALLDOG_META_LEADS_WA_ENABLED: "true", ALLDOG_META_LEADS_ENABLED: "true", ALLDOG_META_LEADS_POLL_ENABLED: "true" };
  delete process.env.ALLDOG_WA_WABA_ID;
  jest.spyOn(console, "warn").mockImplementation(() => {});
});
afterAll(() => {
  process.env = ENV;
});

describe("pure helpers", () => {
  it("test phones → last 4 digits only", () => {
    expect(testPhoneTails("+972500000000, 0542560964")).toEqual(["0000", "0964"]);
    expect(testPhoneTails(undefined)).toEqual([]);
  });
  it("expiry: 0 = never, else ISO + whole days", () => {
    expect(expiryFields(0, now)).toEqual({ at: null, days: null });
    expect(expiryFields(now.getTime() / 1000 + 10 * 86400 + 60, now)).toEqual({ at: "2026-12-15T14:47:00.000Z", days: 10 });
  });
});

describe("dailyTokenCheck", () => {
  it("valid, never expires → ok, stored, no alert", async () => {
    expect(await dailyTokenCheck(cfg, now, json(200, { data: { is_valid: true, expires_at: 0, data_access_expires_at: 0 } }))).toBe("ok");
    expect(alertAllDogFailure).not.toHaveBeenCalled();
    const c = await metaCronConfig();
    expect(c.token).toMatchObject({ status: "ok", isValid: true, expiresAt: null, daysToExpiry: null, checkedAt: now.toISOString() });
  });
  it("expires in 5 days → alert, stored with daysToExpiry 5", async () => {
    const exp = now.getTime() / 1000 + 5 * 86400 + 100;
    expect(await dailyTokenCheck(cfg, now, json(200, { data: { is_valid: true, expires_at: exp } }))).toBe("alerted");
    expect(alertAllDogFailure).toHaveBeenCalledTimes(1);
    expect((await metaCronConfig()).token).toMatchObject({ status: "alerted", daysToExpiry: 5 });
  });
  it("Meta refuses debug_token → alert (not just a log) + stored as unavailable with the code", async () => {
    expect(await dailyTokenCheck(cfg, now, json(400, { error: { code: 100 } }))).toBe("unavailable");
    expect(alertAllDogFailure).toHaveBeenCalledTimes(1);
    expect((await metaCronConfig()).token).toMatchObject({ status: "unavailable", errorCode: 100, isValid: null });
  });
  it("network error → unavailable + alert", async () => {
    const f = jest.fn(async () => {
      throw new Error("ECONNRESET");
    }) as any;
    expect(await dailyTokenCheck(cfg, now, f)).toBe("unavailable");
    expect(alertAllDogFailure).toHaveBeenCalledTimes(1);
  });
  it("not due → nothing fetched, nothing stored", async () => {
    claimOnce.mockResolvedValueOnce(false);
    const f = json(200, {});
    expect(await dailyTokenCheck(cfg, now, f)).toBe("not_due");
    expect(f).not.toHaveBeenCalled();
    expect(auditRows).toHaveLength(0);
  });
  it("the token value never lands in the stored row", async () => {
    await dailyTokenCheck(cfg, now, json(200, { data: { is_valid: true, expires_at: 0 } }));
    expect(JSON.stringify(auditRows)).not.toContain("TOKEN-NOT-REAL");
  });
  it("ALLDOG_WA_WABA_ID set → template statuses stored (missing one marked)", async () => {
    process.env.ALLDOG_WA_WABA_ID = "waba1";
    process.env.ALLDOG_WA_TOKEN = "WA-NOT-REAL";
    const f = jest.fn(async (url: string) =>
      url.includes("message_templates")
        ? { ok: true, status: 200, json: async () => ({ data: [{ name: "meta_lead_first_contact", status: "APPROVED" }, { name: "meta_lead_first_contact_basic", status: "APPROVED" }] }) }
        : { ok: true, status: 200, json: async () => ({ data: { is_valid: true, expires_at: 0 } }) },
    ) as any;
    await dailyTokenCheck(cfg, now, f);
    expect((await metaCronConfig()).token?.templates).toEqual({ meta_lead_first_contact: "APPROVED", meta_lead_first_contact_basic: "APPROVED", meta_lead_reminder: "MISSING", sales_call_reminder: "MISSING" });
  });
});

describe("metaCronConfig", () => {
  it("flags + test phone tails, no secrets", async () => {
    const c = await metaCronConfig();
    expect(c).toMatchObject({ pollEnabled: true, metaLeadsEnabled: true, waEnabled: true, botEnabled: true, botNudgeEnabled: true, testPhonesLast4: ["0000", "0964"], token: null });
  });
});
