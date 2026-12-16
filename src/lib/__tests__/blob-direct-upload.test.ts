import { ownBlobPath, uploadFileProblem, uploadContentType, directUploadErrorText } from "../blob-direct-upload"

const DOG = "service-dogs/abc/"
const OK = "https://vd0izwltrfibbypf.public.blob.vercel-storage.com/service-dogs/abc/doc-x1Y2.pdf"

describe("ownBlobPath", () => {
  it("accepts our store under the dog's folder", () => {
    expect(ownBlobPath(OK, DOG)).toBe("service-dogs/abc/doc-x1Y2.pdf")
  })
  it("rejects other hosts, other folders, traversal, bad types, http", () => {
    expect(ownBlobPath("https://evil.com/service-dogs/abc/a.pdf", DOG)).toBeNull()
    expect(ownBlobPath(OK.replace("/abc/", "/other/"), DOG)).toBeNull()
    expect(ownBlobPath(OK.replace("doc-x1Y2.pdf", "../x/a.pdf"), DOG)).toBeNull()
    expect(ownBlobPath(OK.replace(".pdf", ".exe"), DOG)).toBeNull()
    expect(ownBlobPath(OK.replace("https:", "http:"), DOG)).toBeNull()
    expect(ownBlobPath(123, DOG)).toBeNull()
  })
})

describe("uploadFileProblem", () => {
  it("7MB PDF is fine now (was blocked at 4.5MB)", () => {
    expect(uploadFileProblem({ name: "a.PDF", size: 7 * 1024 * 1024 })).toBeNull()
  })
  it("over 10MB / wrong type", () => {
    expect(uploadFileProblem({ name: "a.pdf", size: 11 * 1024 * 1024 })).toContain("10MB")
    expect(uploadFileProblem({ name: "a.exe", size: 10 })).toBe("סוג קובץ לא מורשה")
  })
})

describe("uploadContentType / directUploadErrorText", () => {
  it("falls back to the extension when the browser type is empty", () => {
    expect(uploadContentType({ name: "x.pdf", type: "" })).toBe("application/pdf")
    expect(uploadContentType({ name: "x.png", type: "image/png" })).toBe("image/png")
  })
  it("Blob library errors become Hebrew", () => {
    expect(directUploadErrorText(new Error("Vercel Blob: Failed to retrieve the client token"))).toContain("ההעלאה נכשלה")
    expect(directUploadErrorText(new Error("כלב לא נמצא"))).toBe("כלב לא נמצא")
  })
})

// Android, גבעת הכלבים 16/12/2026: "חוזה 2027 דיגיטלי" (no ".pdf") → "סוג קובץ לא מורשה".
describe("file picked without an extension", () => {
  const { uploadExtension, sniffContentType, normalizeUploadFile } = require("../blob-direct-upload")
  it("the type decides when the name has no extension", () => {
    expect(uploadFileProblem({ name: "חוזה 2027 דיגיטלי", size: 500_000, type: "application/pdf" })).toBeNull()
    expect(uploadExtension({ name: "חוזה 2027 דיגיטלי", type: "application/pdf" })).toBe("pdf")
    expect(uploadExtension({ name: "scan.PDF", type: "" })).toBe("pdf")
    expect(uploadExtension({ name: "x", type: "application/octet-stream" })).toBe("")
    expect(uploadFileProblem({ name: "x", size: 10, type: "application/x-msdownload" })).toBe("סוג קובץ לא מורשה")
    expect(uploadFileProblem({ name: "a.exe", size: 10, type: "application/pdf" })).toBeNull() // type wins only when allowed — stored as .pdf
  })
  it("sniffs a PDF with no name and no type", () => {
    expect(sniffContentType(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]))).toBe("application/pdf")
    expect(sniffContentType(new Uint8Array([0x4d, 0x5a]))).toBeUndefined()
  })
  it("normalizeUploadFile adds .pdf and the type", async () => {
    const bytes = new TextEncoder().encode("%PDF-1.4 test")
    const noType = await normalizeUploadFile(new File([bytes], "חוזה 2027 דיגיטלי", { type: "" }))
    expect(noType.name).toBe("חוזה 2027 דיגיטלי.pdf")
    expect(noType.type).toBe("application/pdf")
    const typed = await normalizeUploadFile(new File([bytes], "חוזה", { type: "application/pdf" }))
    expect(typed.name).toBe("חוזה.pdf")
    const normal = await normalizeUploadFile(new File([bytes], "contract.pdf", { type: "application/pdf" }))
    expect(normal.name).toBe("contract.pdf")
  })
})
