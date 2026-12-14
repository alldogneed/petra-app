/**
 * Document types of a service dog's file (`ServiceDogProfile.documents`) — client-safe,
 * the single list for the documents tab, the certification tab and the documents API.
 *
 * - DOG_DOC_TYPES: offered in the "מסמכים" tab.
 * - CERT_DOC_TYPES: files of the "תעודת הסמכה" tab (template + certificate, סימבה 14/12/2026);
 *   they are hidden from the documents tab and listed only in the certification tab.
 * - TRAINING_CERT: attachments of the tests tab — never offered here.
 */

export const DOG_DOC_TYPES = [
  { id: "HEALTH_CERT", label: "אישור בריאות" },
  { id: "ANTIBODIES", label: "נוגדנים" },
  { id: "LICENSE", label: "רישיון" },
  { id: "VACCINATION", label: "תעודת חיסונים" },
  { id: "VET_REPORT", label: "דוח וטרינר" },
  { id: "PURCHASE_INVOICE", label: "חשבונית רכש" },
  { id: "VISIT_INVOICE", label: "חשבונית ביקור" },
  { id: "OTHER", label: "אחר" },
] as const;

export const CERT_DOC_TYPES = [
  { id: "CERT_TEMPLATE", label: "קובץ תבנית" },
  { id: "CERT_FILE", label: "קובץ תעודה" },
] as const;

/** Older documents may still carry these generic types. */
const LEGACY_DOC_TYPES = ["MEDICAL", "TRAINING", "LEGAL", "INSURANCE", "ID"] as const;

/** Every type a user may upload a document with or change it to. */
export const VALID_DOG_DOC_TYPES: readonly string[] = [
  ...DOG_DOC_TYPES.map((d) => d.id),
  ...CERT_DOC_TYPES.map((d) => d.id),
  ...LEGACY_DOC_TYPES,
];

export function isValidDogDocType(t: unknown): t is string {
  return typeof t === "string" && VALID_DOG_DOC_TYPES.includes(t);
}

export function isCertDocType(t: unknown): boolean {
  return CERT_DOC_TYPES.some((d) => d.id === t);
}

/** Types shown in the documents tab list (everything except the cert tab and tests tab files). */
export function belongsToDocumentsTab(t: unknown): boolean {
  return t !== "TRAINING_CERT" && !isCertDocType(t);
}
