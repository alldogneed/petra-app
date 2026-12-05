export const dynamic = "force-dynamic";
export const maxDuration = 60;

import { NextRequest, NextResponse } from "next/server";
import { verifyCronAuth, verifyCronAuthWithVault } from "@/lib/cron-auth";

/**
 * GET /api/cron/alldog-meta-leads-poll
 *
 * AllDog: pulls new Meta Lead Ads leads from the form into LeadIntake (src/lib/alldog/meta-leads/poll.ts).
 * Every minute from Supabase pg_cron (prisma/cron_alldog_meta_leads_poll.sql). Off unless
 * ALLDOG_META_LEADS_POLL_ENABLED=true. Then, only with ALLDOG_META_LEADS_ENABLED=true, the stored rows
 * become Petra leads (process.ts), and only with ALLDOG_META_LEADS_WA_ENABLED=true the first WhatsApp
 * goes out (first-message.ts). Part 4: the watchdog for Meta leads not handled by Racheli (watchdog.ts) —
 * only with ALLDOG_META_BOT_RULES_ENABLED=true.
 * Auth: CRON_SECRET or the pg_cron Vault secret.
 */
export async function GET(request: NextRequest) {
  if (!verifyCronAuth(request) && !(await verifyCronAuthWithVault(request))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { pollMetaLeads } = await import("@/lib/alldog/meta-leads/poll");
  const result = await pollMetaLeads();
  const { processMetaIntakes } = await import("@/lib/alldog/meta-leads/process");
  const processed = await processMetaIntakes();
  const { processDueMetaFirstMessages } = await import("@/lib/alldog/meta-leads/first-message");
  const firstMessages = processed.skipped ? null : await processDueMetaFirstMessages();
  const { processMetaWatchdog } = await import("@/lib/alldog/meta-leads/watchdog");
  const watchdog = await processMetaWatchdog();
  // Or (5.12): setup snapshot for the daily pulse check — flags, test-phone tails, last token check. No secrets.
  const { metaCronConfig } = await import("@/lib/alldog/meta-leads/cron-config");
  const config = await metaCronConfig().catch(() => null);
  return NextResponse.json({ ok: !result.error, ...result, processed, firstMessages, watchdog, config, timestamp: new Date().toISOString() });
}
