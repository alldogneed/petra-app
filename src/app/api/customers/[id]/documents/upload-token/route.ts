export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { handleUpload, type HandleUploadBody } from "@vercel/blob/client";
import { prisma } from "@/lib/prisma";
import { isGuardError } from "@/lib/auth-guards";
import { requireCustomerAccess } from "@/lib/customer-access";
import { DIRECT_UPLOAD_CONTENT_TYPES, MAX_FILE_SIZE, fileExtension, isAllowedUploadExtension } from "@/lib/blob-direct-upload";

/**
 * POST /api/customers/[id]/documents/upload-token
 * Issues a short-lived Vercel Blob client token so the browser uploads a customer
 * document directly (up to 10MB). The old form-data route hit Vercel's 4.5MB body limit
 * before our code ran, so scanned/signed contracts failed on mobile with no error at all
 * (support ticket, גבעת הכלבים, 16/12/2026 — Android, "Failed to fetch").
 * Same write rule as the documents route; only under customers/<id>/, allowed types, ≤ 10MB.
 * No upload-completed callback: the client records the document with POST …/documents (JSON).
 */
export async function POST(request: NextRequest, { params }: { params: { id: string } }) {
  const authResult = await requireCustomerAccess(request, "write");
  if (isGuardError(authResult)) return authResult;

  const customer = await prisma.customer.findFirst({
    where: { id: params.id, businessId: authResult.businessId },
    select: { id: true },
  });
  if (!customer) return NextResponse.json({ error: "לקוח לא נמצא" }, { status: 404 });

  let body: HandleUploadBody;
  try { body = (await request.json()) as HandleUploadBody; } catch {
    return NextResponse.json({ error: "בקשה לא תקינה" }, { status: 400 });
  }
  if (body?.type !== "blob.generate-client-token") {
    return NextResponse.json({ error: "בקשה לא תקינה" }, { status: 400 });
  }

  try {
    const result = await handleUpload({
      body,
      request,
      onBeforeGenerateToken: async (pathname) => {
        if (!pathname.startsWith(`customers/${params.id}/`) || pathname.includes("..")) {
          throw new Error("נתיב לא תקין");
        }
        if (!isAllowedUploadExtension(fileExtension(pathname))) throw new Error("סוג קובץ לא מורשה");
        return {
          allowedContentTypes: DIRECT_UPLOAD_CONTENT_TYPES,
          maximumSizeInBytes: MAX_FILE_SIZE,
          addRandomSuffix: true,
          validUntil: Date.now() + 10 * 60 * 1000,
        };
      },
    });
    return NextResponse.json(result);
  } catch (error) {
    const msg = error instanceof Error ? error.message : "שגיאה בהכנת ההעלאה";
    console.error("[customer upload-token]", msg);
    return NextResponse.json({ error: msg }, { status: 400 });
  }
}
