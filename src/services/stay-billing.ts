/** DB side of `src/lib/stay-billing.ts` — billing of boarding stays, scoped to one business. */
import prisma from "@/lib/prisma";
import { computeStayBilling, resizeStayLines, stayBillingUnits, type StayBilling } from "@/lib/stay-billing";
import { ServiceError } from "@/services/types";
import { createOrder, updateOrder } from "@/services/orders";
import { EXCLUDED_ORDER_STATUSES } from "@/lib/lead-deal-value";

export const STAY_BILLING_MAX_IDS = 200;

export interface StayBillingLine { name: string; quantity: number; unitPrice: number; lineTotal: number }
export type StayBillingWithLines = StayBilling & { lines: StayBillingLine[] };

export async function getStaysBilling(businessId: string, stayIds: string[]): Promise<Record<string, StayBillingWithLines>> {
  const ids = Array.from(new Set(stayIds.filter((s) => typeof s === "string" && s.length > 0))).slice(0, STAY_BILLING_MAX_IDS);
  if (ids.length === 0) return {};
  // Only stays of this business — ids from another business simply come back empty.
  const stays = await prisma.boardingStay.findMany({ where: { businessId, id: { in: ids } }, select: { id: true } });
  const ownIds = stays.map((s) => s.id);
  if (ownIds.length === 0) return {};
  const orders = await prisma.order.findMany({
    where: { businessId, relatedEntityType: "BoardingStay", relatedEntityId: { in: ownIds } },
    orderBy: { createdAt: "desc" },
    select: {
      id: true, total: true, status: true, relatedEntityId: true,
      // No orderBy on id (random uuid): rows come back in insertion order, so the stay line stays first.
      lines: { select: { name: true, quantity: true, unitPrice: true, lineTotal: true } },
    },
  });
  const orderIds = orders.map((o) => o.id);
  const payments = await prisma.payment.findMany({
    where: {
      businessId,
      OR: [{ boardingStayId: { in: ownIds } }, ...(orderIds.length ? [{ orderId: { in: orderIds } }] : [])],
    },
    select: { id: true, amount: true, status: true, orderId: true, boardingStayId: true },
  });
  const billing = computeStayBilling(ownIds, orders, payments);
  const out: Record<string, StayBillingWithLines> = {};
  for (const id of ownIds) {
    const lines = orders
      .filter((o) => o.relatedEntityId === id && !EXCLUDED_ORDER_STATUSES.includes(o.status))
      .reverse() // oldest order first → the stay line, then add-ons
      .flatMap((o) => o.lines.map((l) => ({ name: l.name, quantity: l.quantity, unitPrice: l.unitPrice, lineTotal: l.lineTotal })));
    out[id] = { ...billing[id], lines };
  }
  return out;
}

// ─── Link an existing order / add an add-on (גבעת הכלבים 25/11/2026, א.43 + א.45) ────────────────

async function stayOfBusiness(businessId: string, stayId: string) {
  const stay = await prisma.boardingStay.findFirst({
    where: { id: stayId, businessId },
    select: { id: true, customerId: true, petId: true, checkIn: true, checkOut: true, status: true, pet: { select: { name: true } } },
  });
  if (!stay) throw new ServiceError("השהייה לא נמצאה", "NOT_FOUND");
  if (!stay.customerId) throw new ServiceError("לשהייה אין לקוח", "VALIDATION");
  return stay as typeof stay & { customerId: string };
}

/** Orders of the stay's customer that are not linked to anything and not cancelled — "קשר הזמנה קיימת". */
export async function listLinkableOrders(businessId: string, stayId: string) {
  const stay = await stayOfBusiness(businessId, stayId);
  return prisma.order.findMany({
    where: {
      businessId,
      customerId: stay.customerId,
      relatedEntityId: null,
      status: { notIn: EXCLUDED_ORDER_STATUSES },
    },
    orderBy: { createdAt: "desc" },
    take: 30,
    select: { id: true, createdAt: true, total: true, status: true, orderType: true, lines: { select: { name: true }, take: 3 } },
  });
}

/** Link an order the customer already has to the stay. Same customer, not cancelled, not linked elsewhere. */
export async function linkOrderToStay(businessId: string, stayId: string, orderId: string) {
  const stay = await stayOfBusiness(businessId, stayId);
  // Conditional update = the check and the write in one statement (no $transaction — PgBouncer).
  const res = await prisma.order.updateMany({
    where: {
      id: orderId,
      businessId,
      customerId: stay.customerId,
      status: { notIn: EXCLUDED_ORDER_STATUSES },
      OR: [{ relatedEntityId: null }, { relatedEntityType: "BoardingStay", relatedEntityId: stay.id }],
    },
    data: { relatedEntityType: "BoardingStay", relatedEntityId: stay.id },
  });
  if (res.count === 0) throw new ServiceError("לא ניתן לקשר את ההזמנה הזו לשהייה (לקוח אחר, מבוטלת או מקושרת למשהו אחר)", "CONFLICT");
  return { ok: true };
}

export interface StayAddonInput {
  name: string;
  unitPrice: number;
  quantity?: number;
  priceListItemId?: string | null;
}

/**
 * Add an add-on ("תוספת חצי יום", "וטרינר") to the stay's bill. When the stay's newest order can
 * still be edited (draft / confirmed, nothing paid or pending, no invoice — the same guards as any
 * line edit) the line is appended to it; otherwise a separate add-on order linked to the stay is
 * created, so a paid or invoiced order is never rewritten. Either way it counts in the stay's balance.
 */
export async function addStayAddon(businessId: string, stayId: string, input: StayAddonInput) {
  const stay = await stayOfBusiness(businessId, stayId);
  const name = (input.name ?? "").trim().slice(0, 120);
  const quantity = input.quantity ?? 1;
  if (!name) throw new ServiceError("יש לכתוב שם לתוספת", "VALIDATION");
  if (!(typeof input.unitPrice === "number" && isFinite(input.unitPrice) && input.unitPrice >= 0 && input.unitPrice <= 100_000)) {
    throw new ServiceError("סכום לא תקין", "VALIDATION");
  }
  if (!(typeof quantity === "number" && isFinite(quantity) && quantity > 0 && quantity <= 1000)) {
    throw new ServiceError("כמות לא תקינה", "VALIDATION");
  }
  let priceListItemId: string | null = null;
  if (input.priceListItemId) {
    const item = await prisma.priceListItem.findFirst({
      where: { id: input.priceListItemId, priceList: { businessId } },
      select: { id: true },
    });
    if (!item) throw new ServiceError("פריט המחירון לא נמצא", "VALIDATION");
    priceListItemId = item.id;
  }
  const line = { name, unit: "per_unit", quantity, unitPrice: Math.round(input.unitPrice * 100) / 100, priceListItemId };

  const main = await prisma.order.findFirst({
    where: { businessId, relatedEntityType: "BoardingStay", relatedEntityId: stay.id, status: { notIn: EXCLUDED_ORDER_STATUSES } },
    orderBy: { createdAt: "desc" },
    select: {
      id: true, discountType: true, discountValue: true,
      lines: { select: { name: true, unit: true, quantity: true, unitPrice: true, taxMode: true, priceListItemId: true, metadata: true } },
    },
  });
  if (main) {
    try {
      await updateOrder(businessId, prisma, main.id, {
        lines: [
          ...main.lines.map((l) => ({
            name: l.name, unit: l.unit, quantity: l.quantity, unitPrice: l.unitPrice,
            taxMode: l.taxMode ?? undefined, priceListItemId: l.priceListItemId,
            metadata: (() => { try { return l.metadata ? JSON.parse(l.metadata) : undefined; } catch { return undefined; } })(),
          })),
          line,
        ],
        discountType: main.discountType ?? "none",
        discountValue: main.discountValue ?? 0,
      }, { allowUnpaidLineEdit: true });
      return { orderId: main.id, appended: true };
    } catch (e) {
      // Paid / invoiced / changed meanwhile → a separate add-on order below.
      if (!(e instanceof ServiceError) || e.code !== "CONFLICT") throw e;
    }
  }
  const created = await createOrder(businessId, prisma, {
    customerId: stay.customerId,
    orderType: "boarding",
    status: "confirmed",
    petId: stay.petId,
    startAt: stay.checkIn.toISOString(),
    endAt: stay.checkOut ? stay.checkOut.toISOString() : null,
    relatedEntityType: "BoardingStay",
    relatedEntityId: stay.id,
    notes: `תוספת לשהייה של ${stay.pet?.name ?? "הכלב"}`,
    lines: [line],
  });
  return { orderId: created.order?.id as string, appended: false };
}

// ─── Stay dates changed → the linked order follows (גבעת הכלבים 29/11/2026) ─────────────────────

export interface StayOrderSyncItem {
  orderId: string;
  status: "updated" | "manual";
  fromUnits: number | null;
  toUnits: number | null;
  fromTotal: number;
  toTotal: number;
  reason?: string;
}

export interface StayOrderSyncResult {
  /** none = no linked order · updated = every order follows · manual = at least one needs a hand update · skipped = caller chose not to sync */
  status: "none" | "updated" | "manual" | "skipped";
  orders: StayOrderSyncItem[];
}

type StayDates = { checkIn: Date; checkOut: Date | null };

/** Active orders linked to the stay — used to answer "is there something to update?". */
export async function countLinkedStayOrders(businessId: string, stayId: string): Promise<number> {
  return prisma.order.count({
    where: { businessId, relatedEntityType: "BoardingStay", relatedEntityId: stayId, status: { notIn: EXCLUDED_ORDER_STATUSES } },
  });
}

/**
 * After a stay's dates changed: each active linked order gets the stay's dates, and when the number
 * of nights changed its stay line is resized (add-ons untouched, discount kept). An order with a paid /
 * pending payment or an invoice, or whose lines can't be recognised, is left as it is → "manual".
 * Never throws for an order that can't be updated; the stay update has already happened.
 */
export async function syncStayOrderToDates(businessId: string, stayId: string, before: StayDates, after: StayDates): Promise<StayOrderSyncResult> {
  const orders = await prisma.order.findMany({
    where: { businessId, relatedEntityType: "BoardingStay", relatedEntityId: stayId, status: { notIn: EXCLUDED_ORDER_STATUSES } },
    orderBy: { createdAt: "asc" },
    select: {
      id: true, status: true, total: true, discountType: true, discountValue: true,
      lines: { select: { name: true, unit: true, quantity: true, unitPrice: true, taxMode: true, priceListItemId: true, metadata: true } },
    },
  });
  if (orders.length === 0) return { status: "none", orders: [] };

  const fromUnits = stayBillingUnits(before.checkIn, before.checkOut);
  const toUnits = stayBillingUnits(after.checkIn, after.checkOut);
  const unitsChanged = fromUnits != null && toUnits != null && fromUnits !== toUnits;
  const dates = { startAt: after.checkIn.toISOString(), endAt: after.checkOut ? after.checkOut.toISOString() : null };
  const items: StayOrderSyncItem[] = [];

  // Plan first: an add-on-only order (no stay line) just follows the dates when another order of the
  // stay carries the stay line; alone it is a manual update.
  const plans = orders.map((o) => {
    const lines = o.lines.map((l) => ({
      name: l.name, unit: l.unit, quantity: l.quantity, unitPrice: l.unitPrice,
      taxMode: l.taxMode ?? undefined, priceListItemId: l.priceListItemId,
      metadata: (() => { try { return l.metadata ? JSON.parse(l.metadata) : undefined; } catch { return undefined; } })(),
    }));
    return { order: o, plan: unitsChanged ? resizeStayLines(lines, fromUnits!, toUnits!) : null };
  });
  const anyStayLine = plans.some((p) => p.plan?.matched);

  for (const { order: o, plan } of plans) {
    const base = { orderId: o.id, fromUnits, toUnits, fromTotal: o.total, toTotal: o.total };
    try {
      if (!plan || (!plan.matched && anyStayLine) || (plan.matched && !plan.changed)) {
        await updateOrder(businessId, prisma, o.id, dates);
        items.push({ ...base, status: "updated", fromUnits: plan?.matched ? fromUnits : null, toUnits: plan?.matched ? toUnits : null });
        continue;
      }
      if (!plan.matched) {
        items.push({ ...base, status: "manual", reason: "לא זוהתה בהזמנה שורת לינה לעדכון" });
        continue;
      }
      if (o.status !== "draft" && o.status !== "confirmed") {
        items.push({ ...base, status: "manual", reason: "ההזמנה כבר בביצוע או הושלמה" });
        continue;
      }
      const updated = await updateOrder(businessId, prisma, o.id, {
        ...dates,
        lines: plan.lines,
        discountType: o.discountType ?? "none",
        discountValue: o.discountValue ?? 0,
      }, { allowUnpaidLineEdit: true });
      items.push({ ...base, status: "updated", toTotal: updated.total });
    } catch (e) {
      if (e instanceof ServiceError && (e.code === "CONFLICT" || e.code === "VALIDATION")) {
        items.push({ ...base, status: "manual", reason: e.code === "CONFLICT" ? "יש בהזמנה תשלום או מסמך חשבונאי" : e.message });
        continue;
      }
      console.error("syncStayOrderToDates failed:", e);
      items.push({ ...base, status: "manual", reason: "שגיאה בעדכון ההזמנה" });
    }
  }
  return { status: items.some((i) => i.status === "manual") ? "manual" : "updated", orders: items };
}
