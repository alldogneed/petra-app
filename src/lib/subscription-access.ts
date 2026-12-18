/**
 * Subscription access window — single source of truth for "is this paid
 * subscription still usable right now?".
 *
 * A business billed by a Cardcom recurring order (הוראת קבע) is charged by
 * Cardcom on its own schedule, and renew-subscriptions only extends
 * `subscriptionEndsAt` once it sees that charge in the transaction feed. Until
 * then the period has technically "ended" — but the customer is paying and
 * must keep full access, and must NOT be told to renew (a manual renewal on
 * top of the recurring order charges them twice).
 *
 * expire-subscriptions downgrades such a business only after the same grace
 * window, so UI access, banners and the downgrade cron all agree.
 */

export const RECURRING_GRACE_DAYS = 7;

export interface SubscriptionAccessInput {
  subscriptionEndsAt: Date | null;
  subscriptionStatus: string | null;
  cardcomRecurringId: string | null;
}

/** Billed automatically by an active Cardcom recurring order. */
export function hasActiveRecurring(b: SubscriptionAccessInput): boolean {
  return b.subscriptionStatus === "active" && !!b.cardcomRecurringId;
}

/** Last moment paid access is honoured (endsAt + grace for recurring billing). */
export function subscriptionAccessUntil(b: SubscriptionAccessInput): Date | null {
  if (!b.subscriptionEndsAt) return null;
  if (!hasActiveRecurring(b)) return b.subscriptionEndsAt;
  return new Date(b.subscriptionEndsAt.getTime() + RECURRING_GRACE_DAYS * 86_400_000);
}

/** Period ended, but a recurring charge is still expected — keep access, no renew prompt. */
export function isAwaitingRecurringCharge(b: SubscriptionAccessInput, now: Date = new Date()): boolean {
  const until = subscriptionAccessUntil(b);
  return (
    hasActiveRecurring(b) &&
    !!b.subscriptionEndsAt &&
    b.subscriptionEndsAt <= now &&
    !!until &&
    until > now
  );
}

/** Paid access is over (grace included) — effective tier drops to free. */
export function isSubscriptionLapsed(b: SubscriptionAccessInput, now: Date = new Date()): boolean {
  const until = subscriptionAccessUntil(b);
  return !!until && until < now;
}

const MANUAL_DEFAULT_DAYS = 30;

export interface ManualSubscriptionInput extends SubscriptionAccessInput {
  tier: string;
}

/**
 * Owner panel (PATCH /api/owner/tenants/[id]) used to change only `tier`. On a
 * business whose subscription already lapsed (status "expired", endsAt in the
 * past) the panel then showed the paid tier while the customer kept seeing free —
 * auth.ts derives the effective tier from status + endsAt, not from `tier`.
 *
 * Granting a paid tier, or a future end date on a paid tier, must reopen the
 * subscription so what the owner sees is what the customer gets:
 *   - status → "active"
 *   - endsAt → the date the owner set, else the current one if still ahead,
 *     else now + 30 days.
 * Returns the extra fields to write, or null when nothing needs reopening.
 * "cancel_pending" is left alone: the customer asked to stop.
 */
export function reopenOnManualChange(
  existing: ManualSubscriptionInput,
  change: { tier?: string; subscriptionEndsAt?: Date | null },
  now: Date = new Date(),
): { subscriptionStatus: "active"; subscriptionEndsAt: Date } | null {
  const tier = change.tier ?? existing.tier;
  if (tier === "free") return null;
  if (existing.subscriptionStatus === "cancel_pending") return null;

  const touchesTier = change.tier !== undefined && change.tier !== "free";
  const setsFutureEnd = !!change.subscriptionEndsAt && change.subscriptionEndsAt.getTime() > now.getTime();
  if (!touchesTier && !setsFutureEnd) return null;

  const notActive = existing.subscriptionStatus !== "active";
  const lapsed = isSubscriptionLapsed(existing, now) || !existing.subscriptionEndsAt;
  if (!notActive && !lapsed) return null;

  const endsAt = setsFutureEnd
    ? change.subscriptionEndsAt!
    : existing.subscriptionEndsAt && existing.subscriptionEndsAt.getTime() > now.getTime()
      ? existing.subscriptionEndsAt
      : new Date(now.getTime() + MANUAL_DEFAULT_DAYS * 86_400_000);

  return { subscriptionStatus: "active", subscriptionEndsAt: endsAt };
}
