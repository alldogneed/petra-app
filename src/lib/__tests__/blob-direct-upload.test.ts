import { ownBlobPath, uploadFileProblem, uploadContentType, directUploadErrorText, uploadExtension, sniffContentType } from "../blob-direct-upload"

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

describe("files with no extension (Android pickers name a file by its title)", () => {
  // Ticket, גבעת הכלבים, 16/12/2026: "חוזה 2027 דיגיטלי - סוג קובץ לא מורשה".
  const contract = { name: "חוזה 2027 דיגיטלי", size: 300_000, type: "application/pdf" }
  it("a PDF named only by its title is accepted and stored as .pdf", () => {
    expect(uploadFileProblem(contract)).toBeNull()
    expect(uploadExtension(contract)).toBe("pdf")
    expect(uploadContentType(contract)).toBe("application/pdf")
  })
  it("the name's own extension still wins, types map to their extension", () => {
    expect(uploadExtension({ name: "a.PDF", type: "" })).toBe("pdf")
    expect(uploadExtension({ name: "scan", type: "image/jpeg" })).toBe("jpg")
    expect(uploadExtension({ name: "sheet", type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" })).toBe("xlsx")
  })
  it("no extension and no allowed type is still rejected", () => {
    expect(uploadFileProblem({ name: "חוזה", size: 10, type: "" })).toBe("סוג קובץ לא מורשה")
    expect(uploadFileProblem({ name: "חוזה", size: 10, type: "application/octet-stream" })).toBe("סוג קובץ לא מורשה")
    expect(uploadFileProblem({ name: "run", size: 10, type: "application/x-msdownload" })).toBe("סוג קובץ לא מורשה")
  })
  it("recognises PDF / JPEG / PNG by their first bytes", () => {
    expect(sniffContentType(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]))).toBe("application/pdf")
    expect(sniffContentType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg")
    expect(sniffContentType(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBe("image/png")
    expect(sniffContentType(new Uint8Array([0x4d, 0x5a]))).toBeUndefined()
  })
})
