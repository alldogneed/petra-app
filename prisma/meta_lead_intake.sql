-- AllDog — Meta Lead Ads intake (src/lib/alldog/meta-leads, /api/webhooks/alldog-meta-leads).
-- Every leadgen notification is stored here BEFORE Meta gets its 200, so no lead is lost
-- silently; (provider, externalId) is unique, so Meta's retries never create a second row.
-- Plus the new Lead columns for the Meta qualification flow (all nullable, unused by other businesses).
-- Additive and idempotent. Apply to production (only with Or's go-ahead, before merge) with:
--   npx prisma db execute --url "$DIRECT_URL" --file prisma/meta_lead_intake.sql
-- (never `prisma db push` against production).

CREATE TABLE IF NOT EXISTS "LeadIntake" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "leadId" TEXT,
    "pageId" TEXT,
    "formId" TEXT,
    "adId" TEXT,
    "adsetId" TEXT,
    "campaignId" TEXT,
    "answersJson" JSONB,
    "consentGiven" BOOLEAN,
    "consentAt" TIMESTAMP(3),
    "isTest" BOOLEAN NOT NULL DEFAULT false,
    "testPhone" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'received',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LeadIntake_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "LeadIntake_provider_externalId_key" ON "LeadIntake"("provider", "externalId");
CREATE INDEX IF NOT EXISTS "LeadIntake_businessId_status_idx" ON "LeadIntake"("businessId", "status");

ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS "problem" TEXT;
ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS "startTimeframe" TEXT;
ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS "heatScore" TEXT;
ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS "heatReason" TEXT;
ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS "suggestedLostReasonCode" TEXT;
ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS "firstBotMessageAt" TIMESTAMP(3);
ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS "firstReplyAt" TIMESTAMP(3);
ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS "scoredAt" TIMESTAMP(3);
ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS "callBookedAt" TIMESTAMP(3);
ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS "callHeldAt" TIMESTAMP(3);
