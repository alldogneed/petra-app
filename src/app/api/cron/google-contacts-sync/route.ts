export const dynamic = "force-dynamic";
export const maxDuration = 60;

import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { verifyCronAuth, verifyCronAuthWithVault } from "@/lib/cron-auth";
import { syncPendingLeadsToGoogleContacts } from "@/lib/google-contacts";
import { notifyOwnerGoogleContactsFailing } from "@/lib/notify-owner";

/** A failure is reported once leads have waited this long (one bad hour is not an alert). */
const ALERT_AFTER_MS = 3 * 60 * 60 * 1000;

/**
 * GET /api/cron/google-contacts-sync
 *
 * Safety net for rule #42: every business with Google Contacts sync on gets its next chunk
 * (≤ 50) of leads from the LAST 30 DAYS without a Google contact created — the same function as the owner's
 * "סנכרן לידים קיימים" button. Catches leads whose per-lead sync failed or was never hooked
 * (bot / PayCall leads before 16/11/2026). Hourly from Supabase pg_cron
 * (prisma/cron_google_contacts_sync.sql). Auth: CRON_SECRET or the pg_cron Vault secret.
 */
export async function GET(request: NextRequest) {
  if (!verifyCronAuth(request) && !(await verifyCronAuthWithVault(request))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    const businesses = await prisma.business.findMany({
      where: { googleContactsSync: true },
      select: { id: true, name: true },
      take: 200,
    });
    // Recent leads only: the history backfill stays the owner's choice (the button).
    const createdAfter = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const started = Date.now();
    const results: Array<{ businessId: string } & Record<string, unknown>> = [];
    for (const b of businesses) {
      if (Date.now() - started > 45_000) break;
      const r = await syncPendingLeadsToGoogleContacts(b.id, { createdAfter }).catch((err) => ({
        ok: false as const,
        reason: err instanceof Error ? err.message : String(err),
      }));
      results.push({ businessId: b.id, ...r });
      if (!r.ok && (r.reason === "google_error" || r.reason === "not_connected")) {
        const pendingWhere = {
          businessId: b.id,
          googleContactId: null,
          OR: [{ phone: { not: null } }, { email: { not: null } }],
          createdAt: { gte: createdAfter },
        };
        const [pending, oldest] = await Promise.all([
          prisma.lead.count({ where: pendingWhere }),
          prisma.lead.findFirst({ where: pendingWhere, orderBy: { createdAt: "asc" }, select: { createdAt: true } }),
        ]);
        if (oldest && Date.now() - oldest.createdAt.getTime() > ALERT_AFTER_MS) {
          await notifyOwnerGoogleContactsFailing({
            businessId: b.id,
            businessName: b.name,
            reason: r.reason,
            pending,
            oldestPendingAt: oldest.createdAt,
          });
        }
      }
    }
    return NextResponse.json({ ok: true, businesses: businesses.length, results, timestamp: new Date().toISOString() });
  } catch (err) {
    console.error("CRON google-contacts-sync error:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
