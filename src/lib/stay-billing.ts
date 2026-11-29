/**
 * Billing per boarding stay (דור 23/11/2026, round 2): how much the stay costs, how much
 * was paid and what is left. Pure — the DB reads live in `src/services/stay-billing.ts`.
 *
 * A stay's charge = its linked orders (`Order.relatedEntityType "BoardingStay"` +
 * `relatedEntityId`), cancelled orders excluded. A payment counts toward the stay when it is
 * linked to the stay (`Payment.boardingStayId`) OR to one of those orders (`Payment.orderId`)
 * — each payment counted once. `total` = null when no order exists yet (nothing was charged),
 * which is not the same as 0.
 */
import { EXCLUDED_ORDER_STATUSES } from "@/lib/lead-deal-value";
import { israelDayKey } from "@/lib/boarding-overlap";

export interface StayBillingOrder {
  id: string;
  total: number;
  status: string;
  relatedEntityId: string | null;
}

export interface StayBillingPayment {
  id: string;
  amount: number;
  status: string;
  orderId: string | null;
  boardingStayId: string | null;
}

export interface StayBilling {
  /** Newest linked active order (the one a new payment is attached to). */
  orderId: string | null;
  orderCount: number;
  /** Σ linked active orders; null = no order yet. */
  total: number | null;
  paid: number;
  pending: number;
  /** total − paid (never below 0); null when there is no order. */
  balance: number | null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export function computeStayBilling(
  stayIds: string[],
  orders: StayBillingOrder[],
  payments: StayBillingPayment[]
): Record<string, StayBilling> {
  const out: Record<string, StayBilling> = {};
  const activeOrders = orders.filter((o) => !EXCLUDED_ORDER_STATUSES.includes(o.status));
  for (const stayId of stayIds) {
    const own = activeOrders.filter((o) => o.relatedEntityId === stayId);
    const orderIds = new Set(own.map((o) => o.id));
    const seen = new Set<string>();
    let paid = 0;
    let pending = 0;
    for (const p of payments) {
      if (seen.has(p.id)) continue;
      const linked = p.boardingStayId === stayId || (p.orderId != null && orderIds.has(p.orderId));
      if (!linked) continue;
      seen.add(p.id);
      if (p.status === "paid") paid += p.amount || 0;
      else if (p.status === "pending") pending += p.amount || 0;
    }
    const total = own.length ? round2(own.reduce((s, o) => s + (o.total || 0), 0)) : null;
    out[stayId] = {
      // orders arrive newest first from the service
      orderId: own[0]?.id ?? null,
      orderCount: own.length,
      total,
      paid: round2(paid),
      pending: round2(pending),
      balance: total == null ? null : Math.max(0, round2(total - paid)),
    };
  }
  return out;
}

/** Nights × price per night × dogs, the same formula as the boarding form / MCP quote. */
export function stayOrderAmount(nights: number, pricePerNight: number, dogs = 1): number {
  if (!(nights > 0) || !(pricePerNight >= 0)) return 0;
  return round2(nights * pricePerNight * Math.max(1, dogs));
}

// ─── Same-day stays + keeping the order in step with the stay dates (גבעת הכלבים 29/11/2026) ─────

/** Israel calendar nights between check-in and check-out (0 = same day); null = no check-out. */
export function stayNights(checkIn: Date | string, checkOut: Date | string | null | undefined): number | null {
  if (checkOut == null) return null;
  const a = israelDayKey(checkIn);
  const b = israelDayKey(checkOut);
  const diff = Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
  return Math.max(0, diff);
}

/** Check-in and check-out on the same Israel day (settling-in day / day stay = 0 nights). */
export function isDayStay(checkIn: Date | string, checkOut: Date | string | null | undefined): boolean {
  return stayNights(checkIn, checkOut) === 0;
}

/** Billable units of a stay: its nights, a same-day stay = 1 day; null = open-ended. */
export function stayBillingUnits(checkIn: Date | string, checkOut: Date | string | null | undefined): number | null {
  const n = stayNights(checkIn, checkOut);
  return n == null ? null : Math.max(1, n);
}

export interface DayPriceCandidate { id: string; name: string; category?: string | null; unit: string; basePrice: number; isActive?: boolean }

/**
 * Price-list item for a one-day stay: "יום הרגלה" first, then "יום פנסיון" / "פנסיון יום", then a
 * per-day boarding item (day care last). Boarding category only; null = none (the price stays editable).
 */
export function pickDayStayPriceItem<T extends DayPriceCandidate>(items: T[]): T | null {
  const boarding = items.filter((i) => i.isActive !== false && (i.category ?? "").includes("פנסיון"));
  const byName = (re: RegExp) => boarding.find((i) => re.test(i.name));
  return (
    byName(/הרגלה/) ??
    byName(/יום\s*פנסיון|פנסיון\s*(של\s*)?יום|פנסיון\s*יומי/) ??
    boarding.find((i) => i.unit === "per_day" && !/דיי\s*-?\s*קר|דייקר|day\s*care/i.test(i.name)) ??
    boarding.find((i) => i.unit === "per_day") ??
    null
  );
}

export interface ResizableLine { name: string; unit: string; quantity: number; unitPrice: number }

const STAY_UNITS = new Set(["per_night", "per_day", "לילה", "לילות", "יום", "ימים"]);

/** A line that charges for the stay itself (nights / days), not an add-on. */
export function isStayLine(l: { name: string; unit: string }): boolean {
  return STAY_UNITS.has(l.unit) || /פנסיון|לינה|לילה|הרגלה/.test(l.name);
}

/**
 * New quantities after the stay's units changed (oldUnits → newUnits). A stay line whose quantity
 * is a multiple of the old units (nights, or nights × dogs) is scaled; add-ons are left as they are.
 * `matched` false = no line could be recognised → the order needs a manual update.
 */
export function resizeStayLines<T extends ResizableLine>(lines: T[], oldUnits: number, newUnits: number): { lines: T[]; matched: boolean; changed: boolean } {
  let matched = false;
  let changed = false;
  const out = lines.map((l) => {
    if (!isStayLine(l) || oldUnits <= 0 || l.quantity <= 0) return l;
    const factor = l.quantity / oldUnits;
    // From 1 unit any quantity is a "multiple" — a 2 there may be an extra night, not 2 dogs → manual.
    if (!Number.isInteger(factor) || (oldUnits === 1 && factor !== 1)) return l;
    matched = true;
    const quantity = factor * newUnits;
    if (quantity === l.quantity) return l;
    changed = true;
    return { ...l, quantity };
  });
  return { lines: out, matched, changed };
}
