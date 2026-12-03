/**
 * Short ids in MCP tool calls (גבעת הכלבים 3/12/2026): Claude sometimes shortens an id to its first
 * 8 characters ("ecb29fbc"), and a person may give the order number shown on screen (the last 8
 * characters, "E20C7160"). Before a tool runs, such a value is replaced with the full id — only when
 * exactly ONE record of that kind in THIS business matches; otherwise the value is left as is and
 * the tool answers "not found" as before. Never throws.
 */
import prisma from "@/lib/prisma";

/** Tool argument → table. Only whitelisted names ever reach the SQL. */
const ARG_TABLE: Record<string, string> = {
  order_id: "Order",
  customer_id: "Customer",
  client_id: "Customer",
  related_client_id: "Customer",
  pet_id: "Pet",
  related_pet_id: "Pet",
  appointment_id: "Appointment",
  payment_id: "Payment",
  stay_id: "BoardingStay",
  boarding_stay_id: "BoardingStay",
  lead_id: "Lead",
  related_lead_id: "Lead",
  task_id: "Task",
  program_id: "TrainingProgram",
  training_program_id: "TrainingProgram",
  room_id: "Room",
  yard_id: "Yard",
  price_list_item_id: "PriceListItem",
  service_id: "Service",
  block_id: "AvailabilityBlock",
};

/** 8–12 hex characters (a uuid's start or the on-screen order number); a full uuid is left alone. */
export function isShortIdCandidate(v: unknown): v is string {
  return typeof v === "string" && /^[0-9a-f]{8,12}$/i.test(v.trim());
}

export function shortIdTable(arg: string): string | null {
  return Object.prototype.hasOwnProperty.call(ARG_TABLE, arg) ? ARG_TABLE[arg] : null;
}

async function resolveOne(businessId: string, table: string, short: string): Promise<string | null> {
  const prefix = short.toLowerCase();
  // Orders: also the on-screen order number = the id's last 8 characters.
  const suffix = table === "Order" && prefix.length === 8 ? prefix : null;
  const rows: { id: string }[] =
    table === "Pet"
      ? await prisma.$queryRawUnsafe(
          `SELECT p.id FROM "Pet" p LEFT JOIN "Customer" c ON c.id = p."customerId"
           WHERE (p."businessId" = $1 OR c."businessId" = $1) AND p.id LIKE $2 LIMIT 2`,
          businessId, `${prefix}%`,
        )
      : await prisma.$queryRawUnsafe(
          `SELECT id FROM "${table}" WHERE "businessId" = $1 AND (id LIKE $2 OR ($3::text IS NOT NULL AND right(id, 8) = $3)) LIMIT 2`,
          businessId, `${prefix}%`, suffix,
        );
  return rows.length === 1 ? rows[0].id : null;
}

/** Copy of `args` with short ids expanded (only for known id arguments, only on a unique match). */
export async function expandShortIds<T>(businessId: string, args: T): Promise<T> {
  if (!args || typeof args !== "object") return args;
  const out: Record<string, unknown> = { ...(args as Record<string, unknown>) };
  for (const [key, value] of Object.entries(out)) {
    const table = shortIdTable(key);
    if (!table || !isShortIdCandidate(value)) continue;
    try {
      const full = await resolveOne(businessId, table, value.trim());
      if (full) out[key] = full;
    } catch (err) {
      console.error("expandShortIds failed (non-critical):", err);
    }
  }
  return out as T;
}
