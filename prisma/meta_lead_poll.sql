-- AllDog — Meta Lead Ads polling (src/lib/alldog/meta-leads/poll.ts, /api/cron/alldog-meta-leads-poll).
--   LeadIntake.sourceCreatedAt = the lead's created_time at Meta. The poller resumes from the newest
--   stored value (minus an overlap) and the 30-minute "late capture" rule compares it with createdAt
--   (the moment Petra stored the row).
--   Lead.area = the form's area answer (השרון / גוש דן / השפלה / השומרון / אזור אחר); Lead.city stays the exact city.
-- Additive and idempotent. Apply to production (only with Or's go-ahead, before merge) with:
--   npx prisma db execute --url "$DIRECT_URL" --file prisma/meta_lead_poll.sql
-- (never `prisma db push` against production).

ALTER TABLE "LeadIntake" ADD COLUMN IF NOT EXISTS "sourceCreatedAt" TIMESTAMP(3);
CREATE INDEX IF NOT EXISTS "LeadIntake_provider_formId_sourceCreatedAt_idx"
    ON "LeadIntake" ("provider", "formId", "sourceCreatedAt");

ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS "area" TEXT;
