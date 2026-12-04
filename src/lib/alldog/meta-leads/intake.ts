/**
 * AllDog — stores Meta leadgen notifications in LeadIntake (stage B: store only).
 * (provider, externalId) is unique → Meta's retries (up to 36h) never add a second row.
 */
import prisma from "@/lib/prisma";
import { META_LEAD_PROVIDER, initialIntakeStatus, type LeadgenNotification } from "@/lib/alldog/meta-leads/rules";

/** Returns how many NEW rows were stored (duplicates are skipped silently). Throws on DB failure. */
export async function storeLeadgenNotifications(businessId: string, items: LeadgenNotification[]): Promise<number> {
  if (!items.length) return 0;
  const status = initialIntakeStatus();
  const r = await prisma.leadIntake.createMany({
    data: items.map((i) => ({
      businessId,
      provider: META_LEAD_PROVIDER,
      externalId: i.leadgenId,
      pageId: i.pageId,
      formId: i.formId,
      adId: i.adId,
      status,
    })),
    skipDuplicates: true,
  });
  return r.count;
}
