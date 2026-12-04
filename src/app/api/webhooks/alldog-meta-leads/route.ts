/**
 * AllDog — Meta Lead Ads webhook (Page object, field "leadgen"), on the AllDog WhatsApp bot's Meta app.
 *
 * GET  — Meta verification handshake: hub.verify_token must equal ALLDOG_META_LEADS_VERIFY_TOKEN.
 * POST — X-Hub-Signature-256 must match ALLDOG_WA_APP_SECRET (same app; fail closed when unset).
 *        Every leadgen notification for the AllDog page is stored in LeadIntake BEFORE the 200
 *        ("skipped" while ALLDOG_META_LEADS_ENABLED is off). A storage failure returns 500 on
 *        purpose, so Meta retries (it retries for up to 36 hours) — a lead is never dropped silently.
 *
 * Stage B (feasibility): store only — no lead, no WhatsApp. See src/lib/alldog/meta-leads/rules.ts.
 * Public route: the /api/webhooks/ prefix is exempt from session auth in middleware.
 */
import { NextRequest, NextResponse } from "next/server";
import { runAfterResponse } from "@/lib/wait-until";
import { allDogBusinessId } from "@/lib/alldog/config";
import { readEnv } from "@/lib/read-env";
import { alertAllDogFailure } from "@/lib/alldog/failure-alerts";
import { forOurPage, parseLeadgenPayload, verifyHandshake, verifyMetaSignature } from "@/lib/alldog/meta-leads/rules";
import { storeLeadgenNotifications } from "@/lib/alldog/meta-leads/intake";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const sp = request.nextUrl.searchParams;
  const challenge = verifyHandshake(
    sp.get("hub.mode"),
    sp.get("hub.verify_token"),
    sp.get("hub.challenge"),
    readEnv("ALLDOG_META_LEADS_VERIFY_TOKEN")
  );
  if (challenge) return new Response(challenge, { status: 200, headers: { "Content-Type": "text/plain" } });
  return NextResponse.json({ error: "Verification failed" }, { status: 403 });
}

export async function POST(request: NextRequest) {
  let rawBody: string;
  try {
    rawBody = await request.text();
  } catch {
    return NextResponse.json({ error: "Bad request" }, { status: 400 });
  }
  const secret = readEnv("ALLDOG_WA_APP_SECRET");
  if (!secret) {
    console.error("[alldog-meta-leads] ALLDOG_WA_APP_SECRET not configured");
    await runAfterResponse(alertAllDogFailure({ kind: "meta_leads", error: "ALLDOG_WA_APP_SECRET חסר — לידים ממטה נדחים (503), מטה תנסה שוב" }));
    return NextResponse.json({ error: "Server not configured" }, { status: 503 });
  }
  if (!verifyMetaSignature(rawBody, request.headers.get("x-hub-signature-256"), secret)) {
    await runAfterResponse(alertAllDogFailure({ kind: "meta_leads", error: "חתימה לא תקינה (X-Hub-Signature-256) — ההתראה נדחתה (401)" }));
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ received: true, ignored: "malformed" });
  }
  const items = forOurPage(parseLeadgenPayload(body), readEnv("ALLDOG_META_PAGE_ID"));
  if (!items.length) return NextResponse.json({ received: true, stored: 0 });

  const businessId = allDogBusinessId();
  if (!businessId) {
    console.error("[alldog-meta-leads] ALLDOG_BUSINESS_ID not configured");
    await runAfterResponse(alertAllDogFailure({ kind: "meta_leads", error: "ALLDOG_BUSINESS_ID חסר — לידים ממטה לא נשמרו (503), מטה תנסה שוב" }));
    return NextResponse.json({ error: "Server not configured" }, { status: 503 });
  }

  try {
    const stored = await storeLeadgenNotifications(businessId, items);
    console.log(`[alldog-meta-leads] ${items.length} leadgen notification(s), ${stored} new`);
    return NextResponse.json({ received: true, stored });
  } catch (err) {
    console.error("[alldog-meta-leads] store failed:", err instanceof Error ? err.message : err);
    await runAfterResponse(alertAllDogFailure({ kind: "meta_leads", error: err, detail: `leadgen ${items.map((i) => i.leadgenId).join(", ")}` }));
    return NextResponse.json({ error: "Store failed" }, { status: 500 });
  }
}
