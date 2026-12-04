/**
 * AllDog — Meta Lead Ads intake, stage B (store only): signature, handshake, payload parsing,
 * page filter, initial status by flag.
 */
import { createHmac } from "crypto";
import {
  forOurPage,
  initialIntakeStatus,
  isMetaLeadsEnabled,
  parseLeadgenPayload,
  verifyHandshake,
  verifyMetaSignature,
} from "@/lib/alldog/meta-leads/rules";

const SECRET = "test-app-secret";
const sign = (body: string, secret = SECRET) => `sha256=${createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;

const payload = (changes: unknown[], object = "page") =>
  ({ object, entry: [{ id: "PAGE1", time: 1764800000, changes }] });
const leadgen = (v: Record<string, unknown>) => ({ field: "leadgen", value: v });

describe("verifyMetaSignature", () => {
  const body = JSON.stringify(payload([leadgen({ leadgen_id: "L1" })]));
  it("accepts a correct signature", () => expect(verifyMetaSignature(body, sign(body), SECRET)).toBe(true));
  it("rejects a wrong secret", () => expect(verifyMetaSignature(body, sign(body, "other"), SECRET)).toBe(false));
  it("rejects a tampered body", () => expect(verifyMetaSignature(body + " ", sign(body), SECRET)).toBe(false));
  it("rejects a missing header", () => expect(verifyMetaSignature(body, null, SECRET)).toBe(false));
  it("rejects a header without sha256=", () => expect(verifyMetaSignature(body, sign(body).slice(7), SECRET)).toBe(false));
  it("fails closed without a secret", () => expect(verifyMetaSignature(body, sign(body), undefined)).toBe(false));
});

describe("verifyHandshake", () => {
  it("echoes the challenge for the right token", () => expect(verifyHandshake("subscribe", "tok", "123", "tok")).toBe("123"));
  it("refuses a wrong token", () => expect(verifyHandshake("subscribe", "bad", "123", "tok")).toBeNull());
  it("refuses when no token is configured", () => expect(verifyHandshake("subscribe", "tok", "123", undefined)).toBeNull());
  it("refuses another mode", () => expect(verifyHandshake("unsubscribe", "tok", "123", "tok")).toBeNull());
});

describe("parseLeadgenPayload", () => {
  it("reads every id Meta sends", () => {
    expect(
      parseLeadgenPayload(payload([leadgen({ leadgen_id: "L1", page_id: "PAGE1", form_id: "F1", ad_id: "A1", adgroup_id: "A1", created_time: 1764800001 })]))
    ).toEqual([{ leadgenId: "L1", pageId: "PAGE1", formId: "F1", adId: "A1", createdTime: 1764800001 }]);
  });
  it("organic / test lead: no ad id is kept as null (not treated as test here)", () => {
    expect(parseLeadgenPayload(payload([leadgen({ leadgen_id: "L2", form_id: "F1" })]))[0]).toMatchObject({ leadgenId: "L2", adId: null, pageId: "PAGE1" });
  });
  it("numeric ids become strings, adgroup_id is the fallback for ad_id", () => {
    expect(parseLeadgenPayload(payload([leadgen({ leadgen_id: 123, adgroup_id: 456 })]))[0]).toMatchObject({ leadgenId: "123", adId: "456" });
  });
  it("drops duplicates within one batch", () => {
    expect(parseLeadgenPayload(payload([leadgen({ leadgen_id: "L1" }), leadgen({ leadgen_id: "L1" })]))).toHaveLength(1);
  });
  it("ignores other fields, other objects and junk", () => {
    expect(parseLeadgenPayload(payload([{ field: "feed", value: { leadgen_id: "X" } }]))).toEqual([]);
    expect(parseLeadgenPayload(payload([leadgen({ leadgen_id: "L1" })], "whatsapp_business_account"))).toEqual([]);
    expect(parseLeadgenPayload(payload([leadgen({})]))).toEqual([]);
    expect(parseLeadgenPayload(null)).toEqual([]);
    expect(parseLeadgenPayload({ object: "page", entry: "x" })).toEqual([]);
  });
});

describe("forOurPage", () => {
  const items = parseLeadgenPayload({
    object: "page",
    entry: [
      { id: "PAGE1", changes: [leadgen({ leadgen_id: "L1", page_id: "PAGE1" })] },
      { id: "PAGE2", changes: [leadgen({ leadgen_id: "L2", page_id: "PAGE2" })] },
    ],
  });
  it("keeps only the configured page", () => expect(forOurPage(items, "PAGE1").map((i) => i.leadgenId)).toEqual(["L1"]));
  it("keeps all when no page is configured", () => expect(forOurPage(items, undefined)).toHaveLength(2));
});

describe("initial status", () => {
  const orig = process.env.ALLDOG_META_LEADS_ENABLED;
  afterEach(() => {
    if (orig === undefined) delete process.env.ALLDOG_META_LEADS_ENABLED;
    else process.env.ALLDOG_META_LEADS_ENABLED = orig;
  });
  it("flag off → skipped (stored, processed later)", () => {
    delete process.env.ALLDOG_META_LEADS_ENABLED;
    expect(isMetaLeadsEnabled()).toBe(false);
    expect(initialIntakeStatus()).toBe("skipped");
  });
  it("flag on → received", () => {
    process.env.ALLDOG_META_LEADS_ENABLED = " TRUE\n";
    expect(initialIntakeStatus()).toBe("received");
  });
});
