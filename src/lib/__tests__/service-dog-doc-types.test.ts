import { isValidDogDocType, isCertDocType, belongsToDocumentsTab, DOG_DOC_TYPES } from "../service-dog-doc-types";

describe("service dog document types", () => {
  it("accepts every type the documents tab offers (they used to be saved as OTHER on direct upload)", () => {
    for (const t of DOG_DOC_TYPES) expect(isValidDogDocType(t.id)).toBe(true);
  });
  it("accepts the certification-tab types and legacy types, rejects others", () => {
    expect(isValidDogDocType("CERT_TEMPLATE")).toBe(true);
    expect(isValidDogDocType("CERT_FILE")).toBe(true);
    expect(isValidDogDocType("MEDICAL")).toBe(true);
    expect(isValidDogDocType("TRAINING_CERT")).toBe(false);
    expect(isValidDogDocType("<script>")).toBe(false);
    expect(isValidDogDocType(undefined)).toBe(false);
  });
  it("keeps certificate files and test attachments out of the documents tab", () => {
    expect(isCertDocType("CERT_FILE")).toBe(true);
    expect(belongsToDocumentsTab("CERT_TEMPLATE")).toBe(false);
    expect(belongsToDocumentsTab("TRAINING_CERT")).toBe(false);
    expect(belongsToDocumentsTab("HEALTH_CERT")).toBe(true);
    expect(belongsToDocumentsTab("SOMETHING_OLD")).toBe(true);
  });
});
