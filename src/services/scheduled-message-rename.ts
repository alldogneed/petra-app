/** DB side of `src/lib/scheduled-message-rename.ts` — refresh a customer's pending messages after a rename. */
import type { PrismaClient } from "@prisma/client";
type DbClient = PrismaClient;
import { renameInPayload } from "@/lib/scheduled-message-rename";

/**
 * Pending messages of this customer get `newName` in place of `oldName` (template params + body).
 * Each row is written only while it is still PENDING (a message the cron already claimed is left
 * alone). Never throws — the rename itself already succeeded. Returns how many rows changed.
 */
export async function renameInPendingMessages(
  db: DbClient,
  businessId: string,
  customerId: string | null | undefined,
  oldName: string | null | undefined,
  newName: string | null | undefined,
): Promise<number> {
  if (!customerId || !oldName || !newName || oldName.trim() === newName.trim()) return 0;
  try {
    const rows = await db.scheduledMessage.findMany({
      where: { businessId, customerId, status: "PENDING" },
      select: { id: true, payloadJson: true },
      take: 500,
    });
    let changed = 0;
    for (const r of rows) {
      const next = renameInPayload(r.payloadJson, oldName, newName);
      if (!next) continue;
      const res = await db.scheduledMessage.updateMany({
        where: { id: r.id, businessId, status: "PENDING" },
        data: { payloadJson: next },
      });
      changed += res.count;
    }
    return changed;
  } catch (err) {
    console.error("renameInPendingMessages failed (non-critical):", err);
    return 0;
  }
}
