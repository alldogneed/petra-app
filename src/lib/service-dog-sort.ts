/**
 * Sort orders of the service-dog list (client-safe).
 *
 * - Default: birth date, oldest first (dogs without a birth date last).
 * - "מוסמך" filter (סימבה 17/12/2026): by certification MONTH regardless of year —
 *   every dog certified in January (2025, 2026, 2027…), then February, and so on.
 *   Inside a month: year (older first), then day, then name. Dogs without a
 *   certification date go last, by name.
 *
 * certificationDate is a date-only value saved as UTC midnight, so the UTC
 * month/day are read (a local-time read could move the 1st to the previous month).
 */

type SortableDog = {
  certificationDate?: string | Date | null;
  pet: { name: string; birthDate?: string | Date | null };
};

function time(v: string | Date | null | undefined): number | null {
  if (!v) return null;
  const t = new Date(v).getTime();
  return Number.isNaN(t) ? null : t;
}

function byName(a: SortableDog, b: SortableDog): number {
  return (a.pet.name || "").localeCompare(b.pet.name || "", "he");
}

export function compareByBirthDate(a: SortableDog, b: SortableDog): number {
  const ta = time(a.pet.birthDate) ?? Infinity;
  const tb = time(b.pet.birthDate) ?? Infinity;
  if (ta !== tb) return ta < tb ? -1 : 1;
  return 0;
}

export function compareByCertificationMonth(a: SortableDog, b: SortableDog): number {
  const ta = time(a.certificationDate);
  const tb = time(b.certificationDate);
  if (ta === null || tb === null) {
    if (ta === null && tb === null) return byName(a, b);
    return ta === null ? 1 : -1;
  }
  const da = new Date(ta);
  const db = new Date(tb);
  return (
    da.getUTCMonth() - db.getUTCMonth() ||
    da.getUTCFullYear() - db.getUTCFullYear() ||
    da.getUTCDate() - db.getUTCDate() ||
    byName(a, b)
  );
}
