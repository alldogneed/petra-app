/**
 * AllDog staff alerts to Racheli — template order + fallback when the WhatsApp does not arrive (Or, 6.12).
 * Real: whatsapp-template-chain, staff-alert, the whatsapp-status webhook route. Mocked: Meta sends
 * (sendWhatsAppTemplate), Prisma (in memory), email, Or's alert.
 */
import { NextRequest } from "next/server";

type Row = Record<string, any>;
const db = { audit: [] as Row[], logs: [] as Row[] };
const claims = new Set<string>();
/** Template name → Meta's answer at send time. Missing = accepted. */
let metaAnswer: Record<string, { success: boolean; error?: string }> = {};
const sends: Array<{ templateName: string; bodyParams: string[]; context: string; to: string }> = [];
const emails: Row[] = [];
const ownerAlerts: Row[] = [];
let wamidSeq = 0;

const mockPrisma: Row = {
  auditLog: {
    create: jest.fn(async ({ data }: Row) => { db.audit.push(data); return data; }),
    findFirst: jest.fn(async ({ where }: Row) => db.audit.find((r) => r.action === where.action && r.targetId === where.targetId && r.actorBusinessId === where.actorBusinessId) ?? null),
  },
  businessUser: { findFirst: jest.fn(async () => ({ user: { email: "racheli@example.com" } })) },
  lead: { findFirst: jest.fn(async () => ({ problem: "נביחות על אנשים", area: "רמת גן", city: null, requestedService: null, stage: "st1" })) },
  leadStage: { findFirst: jest.fn(async () => ({ name: "הועבר לנציגה" })) },
  whatsAppMessageLog: {
    findUnique: jest.fn(async ({ where }: Row) => db.logs.find((l) => l.wamid === where.wamid) ?? null),
    updateMany: jest.fn(async ({ where, data }: Row) => {
      const l = db.logs.find((x) => x.wamid === where.wamid && where.status.in.includes(x.status));
      if (!l) return { count: 0 };
      Object.assign(l, data);
      return { count: 1 };
    }),
  },
};
jest.mock("@/lib/prisma", () => ({ __esModule: true, default: mockPrisma, prisma: mockPrisma }));
jest.mock("@/lib/rate-limit", () => ({
  claimOnce: jest.fn(async (key: string) => { if (claims.has(key)) return false; claims.add(key); return true; }),
}));
jest.mock("@/lib/alldog/config", () => ({
  allDogBusinessId: () => "biz-alldog",
  voiceAgentSettings: () => ({ salesRepPhone: "054-111-8080", salesRepUserId: "u-racheli", salesRepName: "רחלי" }),
}));
jest.mock("@/lib/verticals/template-audit", () => ({ chainNeedsVerticalCheck: () => false, adaptChainForVertical: (s: unknown) => s }));
jest.mock("@/lib/whatsapp", () => ({
  sendWhatsAppTemplate: jest.fn(async (i: Row) => {
    sends.push({ templateName: i.templateName, bodyParams: i.bodyParams, context: i.context, to: i.to });
    const a = metaAnswer[i.templateName] ?? { success: true };
    if (!a.success) return { success: false, error: a.error };
    const wamid = `wamid.${++wamidSeq}`;
    db.logs.push({ wamid, businessId: i.businessId, context: i.context, templateName: i.templateName, toPhone: i.to, status: "accepted" });
    return { success: true, messageSid: wamid };
  }),
  sendWhatsAppMessage: jest.fn(async () => ({ success: false, error: "no free text in this test" })),
}));
jest.mock("@/lib/email", () => ({ sendEmail: jest.fn(async (e: Row) => { emails.push(e); }) }));
jest.mock("@/lib/notify-owner", () => ({
  notifyOwnerAllDog: jest.fn(async (a: Row) => { ownerAlerts.push(a); }),
  notifyOwnerWhatsAppFailure: jest.fn(async () => {}),
}));
jest.mock("@/lib/whatsapp-connections", () => ({ findBusinessIdByPhoneNumberId: async () => null }));
jest.mock("@/lib/wait-until", () => ({ runAfterResponse: async (p: Promise<unknown>) => p }));

import { sendStaffAlert, staffAlertSteps, STAFF_ALERT_TEMPLATE, isStaffAlertFallbackOn } from "@/lib/alldog/staff-alert";
import { POST as statusWebhook } from "@/app/api/webhooks/whatsapp-status/route";
import { isCustomerFacingContext } from "@/lib/whatsapp-failure";

const ENV = { ...process.env };
const RACHELI = "972541118080";
const LEGACY = [
  { name: "petra_alldog_owner_alert", params: ["כותרת", "דנה · 0541234567", "פרטים", "https://petra-app.com/leads?lead=l1"] },
  { name: "petra_lead_notification", params: ["כותרת", "0541234567", "פרטים"] },
];
const CONTENT = {
  title: "ליד ממטה לא טופל 3 שעות עבודה · דנה כהן",
  who: "דנה כהן · 0541234567",
  maskedWho: "דנה כהן · 054-***-567",
  details: "הועבר לנציגה 06/12 10:00 ועדיין אין מענה",
  url: "https://petra-app.com/leads?lead=l1",
};
const FIELDS = { type: "ליד ממטה לא טופל 3 שעות עבודה", name: "דנה כהן", phone: "0541234567", problem: "נביחות על אנשים", area: "רמת גן", stage: "הועבר לנציגה" };

function alert() {
  return sendStaffAlert({
    businessId: "biz-alldog", to: RACHELI, context: "meta_watchdog", alertKey: "conv-1",
    fields: FIELDS, sourceLabel: "לא טופל", content: CONTENT, legacySteps: LEGACY,
  });
}
function failedStatus(wamid: string, code = 131049) {
  const body = {
    entry: [{ changes: [{ value: {
      metadata: { phone_number_id: "1079067058616014" },
      statuses: [{ id: wamid, status: "failed", recipient_id: RACHELI, errors: [{ code, title: "This message was not delivered to maintain healthy ecosystem engagement." }] }],
    } }] }],
  };
  return statusWebhook(new NextRequest("https://petra-app.com/api/webhooks/whatsapp-status", { method: "POST", body: JSON.stringify(body) }));
}

beforeEach(() => {
  db.audit = []; db.logs = []; claims.clear(); sends.length = 0; emails.length = 0; ownerAlerts.length = 0;
  metaAnswer = {}; wamidSeq = 0;
  process.env = { ...ENV, ALLDOG_STAFF_ALERT_FALLBACK_ENABLED: "true" };
  delete process.env.META_APP_SECRET;
  delete process.env.RESEND_API_KEY;
  delete process.env.ALLDOG_SALES_REP_EMAIL;
});
afterAll(() => { process.env = ENV; });

describe("staff alert chain (flag on)", () => {
  it("order: petra_staff_alert (6 params) → petra_lead_notification → petra_biz_lead_alert (5 params each); no petra_alldog_owner_alert", () => {
    const steps = staffAlertSteps(FIELDS, "לא טופל");
    expect(steps.map((s) => s.name)).toEqual([STAFF_ALERT_TEMPLATE, "petra_lead_notification", "petra_biz_lead_alert"]);
    expect(steps[0].params).toEqual(["ליד ממטה לא טופל 3 שעות עבודה", "דנה כהן", "0541234567", "נביחות על אנשים", "רמת גן", "הועבר לנציגה"]);
    expect(steps[1].params).toEqual(["(לא טופל) דנה כהן", "0541234567", "נביחות על אנשים", "רמת גן", "הועבר לנציגה"]);
  });

  it("missing fields become \"לא צוין\" (Meta rejects empty params)", () => {
    const steps = staffAlertSteps({ type: "x", name: "דנה", phone: null, problem: "", area: null, stage: undefined }, "שיחה");
    expect(steps[0].params).toEqual(["x", "דנה", "לא צוין", "לא צוין", "לא צוין", "לא צוין"]);
    expect(steps.every((s) => s.params.every((p) => p.length > 0))).toBe(true);
  });

  it("first template rejected at send time (not approved yet) → the next template goes out; nothing else", async () => {
    metaAnswer[STAFF_ALERT_TEMPLATE] = { success: false, error: "(#132001) Template name does not exist in the translation" };
    const r = await alert();
    expect(r).toMatchObject({ success: true, templateName: "petra_lead_notification" });
    expect(sends.map((s) => s.templateName)).toEqual([STAFF_ALERT_TEMPLATE, "petra_lead_notification"]);
    expect(db.audit).toHaveLength(1); // kept for the webhook
    expect(db.audit[0]).toMatchObject({ action: "ALLDOG_STAFF_ALERT_SENT", targetId: r.messageSid, actorBusinessId: "biz-alldog" });
    expect(emails).toHaveLength(0);
    expect(ownerAlerts).toHaveLength(0);
  });

  it("every template rejected at send time → email to Racheli + alert to Or right away, once", async () => {
    for (const n of [STAFF_ALERT_TEMPLATE, "petra_lead_notification", "petra_biz_lead_alert"]) metaAnswer[n] = { success: false, error: "rejected" };
    expect((await alert()).success).toBe(false);
    await alert(); // same conversation again → no second fallback
    expect(emails).toHaveLength(1);
    expect(emails[0].to).toBe("racheli@example.com");
    expect(emails[0].html).toContain("0541234567"); // Racheli gets the full phone to call back
    expect(ownerAlerts).toHaveLength(1);
    expect(ownerAlerts[0].title).toContain("ההתראה לרחלי בוואטסאפ לא נמסרה");
    expect(ownerAlerts[0].lines.join(" ")).not.toContain("0541234567"); // Or: masked only
    expect(ownerAlerts[0].lines).toContain("נשלח לה מייל במקום");
  });
});

describe("the real failure: Meta accepted, then 131049 on the status webhook", () => {
  it("first template accepted → webhook `failed` 131049 → email to Racheli + alert to Or; a repeated webhook sends nothing more", async () => {
    const r = await alert();
    expect(r).toMatchObject({ success: true, templateName: STAFF_ALERT_TEMPLATE });
    expect(emails).toHaveLength(0); // "accepted" — nothing to do yet

    const res = await failedStatus(r.messageSid!);
    expect(res.status).toBe(200);
    expect(db.logs[0]).toMatchObject({ status: "failed", errorCode: "131049" });
    expect(emails).toHaveLength(1);
    expect(emails[0]).toMatchObject({ to: "racheli@example.com" });
    expect(emails[0].subject).toContain("ליד ממטה לא טופל 3 שעות עבודה");
    expect(emails[0].html).toContain("דנה כהן · 0541234567");
    expect(emails[0].html).toContain("https://petra-app.com/leads?lead=l1");
    expect(ownerAlerts).toHaveLength(1);
    expect(ownerAlerts[0].lines).toContain("דנה כהן · 054-***-567");
    expect(ownerAlerts[0].lines.join(" ")).toContain("131049");

    // Meta re-delivers the same status / the row was already moved → nothing more.
    db.logs[0].status = "accepted";
    await failedStatus(r.messageSid!);
    expect(emails).toHaveLength(1);
    expect(ownerAlerts).toHaveLength(1);
  });

  it("ALLDOG_SALES_REP_EMAIL set → that address; no email anywhere → Or is told no email went", async () => {
    process.env.ALLDOG_SALES_REP_EMAIL = "rep@alldog.example";
    const r1 = await alert();
    await failedStatus(r1.messageSid!);
    expect(emails[0].to).toBe("rep@alldog.example");

    delete process.env.ALLDOG_SALES_REP_EMAIL;
    mockPrisma.businessUser.findFirst.mockResolvedValueOnce(null);
    const r2 = await sendStaffAlert({
      businessId: "biz-alldog", to: RACHELI, context: "meta_watchdog", alertKey: "conv-2",
      fields: FIELDS, sourceLabel: "לא טופל", content: CONTENT, legacySteps: LEGACY,
    });
    await failedStatus(r2.messageSid!);
    expect(emails).toHaveLength(1);
    expect(ownerAlerts[1].lines).toContain("אין לה כתובת מייל במערכת, לא נשלח מייל");
  });

  it("not handled: another business, another recipient, or a customer flow → the old webhook path", async () => {
    db.logs.push(
      { wamid: "w-other-biz", businessId: "biz-x", context: "lead_alert", templateName: "petra_lead_notification", toPhone: RACHELI, status: "accepted" },
      { wamid: "w-other-phone", businessId: "biz-alldog", context: "meta_watchdog", templateName: "petra_lead_notification", toPhone: "972500000000", status: "accepted" },
      { wamid: "w-customer", businessId: "biz-alldog", context: "lead_followup", templateName: "x", toPhone: RACHELI, status: "accepted" },
    );
    for (const w of ["w-other-biz", "w-other-phone", "w-customer"]) await failedStatus(w);
    expect(emails).toHaveLength(0);
    expect(ownerAlerts).toHaveLength(0);
  });
});

describe("flag off (default) — nothing changes", () => {
  beforeEach(() => { delete process.env.ALLDOG_STAFF_ALERT_FALLBACK_ENABLED; });

  it("is off unless set to \"true\"", () => {
    expect(isStaffAlertFallbackOn()).toBe(false);
    process.env.ALLDOG_STAFF_ALERT_FALLBACK_ENABLED = "1";
    expect(isStaffAlertFallbackOn()).toBe(false);
  });

  it("the caller's old chain, no record, no fallback — even when the webhook later reports 131049", async () => {
    const r = await alert();
    expect(sends.map((s) => s.templateName)).toEqual(["petra_alldog_owner_alert"]);
    expect(sends[0].bodyParams).toEqual(LEGACY[0].params);
    expect(db.audit).toHaveLength(0);
    await failedStatus(r.messageSid!);
    expect(emails).toHaveLength(0);
    expect(ownerAlerts).toHaveLength(0);
  });
});

describe("watchdog failures are staff alerts, not customer messages", () => {
  it("meta_watchdog is not a customer-facing context", () => {
    expect(isCustomerFacingContext("meta_watchdog")).toBe(false);
  });
});
