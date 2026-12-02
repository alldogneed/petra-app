import { renameInPayload } from "@/lib/scheduled-message-rename";

describe("renameInPayload (נדב 1/12/2026)", () => {
  const payload = JSON.stringify({
    body: "שלום דנה! תודה שהגעתם של רקסי. רקסיקו לא משתנה",
    flow: "appointment_followup",
    templateChain: [{ name: "petra_appointment_followup", params: ["דנה", "רקסי", "03-1234567"] }],
  });

  it("replaces the exact template param and the whole word in the body", () => {
    const out = JSON.parse(renameInPayload(payload, "רקסי", "בונו")!);
    expect(out.templateChain[0].params).toEqual(["דנה", "בונו", "03-1234567"]);
    expect(out.body).toBe("שלום דנה! תודה שהגעתם של בונו. רקסיקו לא משתנה");
    expect(out.flow).toBe("appointment_followup");
  });

  it("customer rename touches only the customer param", () => {
    const out = JSON.parse(renameInPayload(payload, "דנה", "דנה כהן")!);
    expect(out.templateChain[0].params[0]).toBe("דנה כהן");
    expect(out.templateChain[0].params[1]).toBe("רקסי");
  });

  it("legacy metaTemplateParams are handled", () => {
    const out = JSON.parse(renameInPayload(JSON.stringify({ metaTemplateParams: ["רקסי", "x"] }), "רקסי", "בונו")!);
    expect(out.metaTemplateParams).toEqual(["בונו", "x"]);
  });

  it("returns null when nothing changes or input is bad", () => {
    expect(renameInPayload(payload, "מקס", "בונו")).toBeNull();
    expect(renameInPayload(payload, "רקסי", "רקסי")).toBeNull();
    expect(renameInPayload("not json", "רקסי", "בונו")).toBeNull();
    expect(renameInPayload(payload, "", "בונו")).toBeNull();
  });
});
