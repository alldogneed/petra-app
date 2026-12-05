/**
 * Order "דרישת תשלום" sent from Petra's number with the approved hand-made template
 * `petra_payment_request` ({{1}} name · {{2}} service · {{3}} total · {{4}} payment link ·
 * {{5}} business phone) — works outside the customer's 24h window (נדב 4/12/2026).
 * Pure + client-safe.
 */

/** Meta rejects template params with newlines, tabs or 4+ spaces. */
export function templateParam(s: string, max = 200): string {
  const clean = s.replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

/** "מפגש אבחון, תוספת נסיעות" (unique names, ≤ 80 chars). */
export function itemsLabel(lines: Array<{ name: string }>): string {
  const names = Array.from(new Set(lines.map((l) => l.name.trim()).filter(Boolean)));
  return templateParam(names.join(", ") || "ההזמנה", 80);
}

const STRIPE_HOSTS = new Set(["checkout.stripe.com", "buy.stripe.com"]);

/**
 * Links the server will put in the template: the order's own product links (price list
 * "קישור לתשלום") — or, when none, one Stripe checkout link the dialog created. A client
 * cannot make Petra's number send an arbitrary URL.
 */
export function allowedPaymentLinks(productLinks: Array<string | null | undefined>, clientLink: unknown): string[] {
  const products = Array.from(
    new Set(productLinks.map((l) => (l ?? "").trim()).filter((l) => /^https?:\/\/\S+$/i.test(l)))
  );
  if (products.length > 0) return products.slice(0, 3);
  if (typeof clientLink !== "string" || clientLink.length > 1000) return [];
  try {
    const u = new URL(clientLink);
    return u.protocol === "https:" && STRIPE_HOSTS.has(u.hostname) ? [u.toString()] : [];
  } catch {
    return [];
  }
}

export function paymentRequestParams(p: {
  customerName: string;
  lines: Array<{ name: string }>;
  totalLabel: string;
  links: string[];
  phone: string | null;
}): string[] {
  return [
    templateParam(p.customerName, 60) || "לקוח יקר",
    itemsLabel(p.lines),
    templateParam(p.totalLabel, 30),
    p.links.join(" | "),
    templateParam(p.phone ?? "", 30),
  ];
}
