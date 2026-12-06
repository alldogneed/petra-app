/**
 * Multi-channel lead alert — WhatsApp + email + in-app notification.
 *
 * WhatsApp templates alone proved unreliable for owner alerts: Meta
 * frequency-caps MARKETING-category templates per recipient and drops them
 * with no API error, and it silently re-categorized our UTILITY template
 * back to MARKETING. Email and the in-app bell are fully under our control,
 * so a new lead can never again vanish without a trace.
 */

import prisma from "@/lib/prisma";
import { sendWhatsAppMessage, sendWhatsAppTemplate } from "@/lib/whatsapp";
import { toWhatsAppPhone } from "@/lib/utils";

const SOURCE_LABELS: Record<string, string> = {
  manual: "הוספה ידנית", facebook: "פייסבוק", instagram: "אינסטגרם",
  website: "אתר אינטרנט", google: "גוגל", tiktok: "טיקטוק",
  referral: "המלצה מלקוח", signage: "שלט", whatsapp: "וואטסאפ", other: "אחר",
};

// Newest (transactionally-worded UTILITY) first; older templates as fallback.
const LEAD_TEMPLATES = ["petra_lead_notification", "petra_biz_lead_alert"];

export interface LeadAlertInput {
  businessId: string;
  businessPhone: string | null;
  featureOverrides: Record<string, unknown> | null;
  lead: {
    name: string;
    phone: string | null;
    requestedService: string | null;
    city: string | null;
    source: string | null;
  };
  /**
   * Owners who get no bell for this lead because another bell about it reaches them (AllDog's
   * voice agent: the sales rep gets the one with the call summary). Email and WhatsApp unchanged.
   */
  skipBellUserIds?: string[];
  /**
   * "returning" (Or, 5.12): an existing lead filled the Meta form again. Same channels; the WhatsApp
   * template gets "(חוזר)" before the name (no new template), bell / email get their own title + the stage.
   */
  kind?: "new" | "returning";
  /** The lead's current stage name — shown for a returning lead. */
  stageName?: string | null;
}

export const RETURNING_LEAD_TITLE = "ליד קיים השאיר פרטים שוב בטופס מטה";

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** Send the alert on every channel. Never throws — each channel logs its own failures. */
export async function sendLeadAlert(input: LeadAlertInput): Promise<void> {
  const { businessId, businessPhone, featureOverrides, lead } = input;

  const phoneParam = lead.phone || "לא צוין";
  const serviceParam = lead.requestedService || "לא צוין";
  const cityParam = lead.city || "לא צוין";
  const sourceParam = SOURCE_LABELS[lead.source ?? ""] ?? lead.source ?? "לא צוין";
  const returning = input.kind === "returning";
  const stageLine = returning ? ` · שלב: ${input.stageName || "לא ידוע"}` : "";
  const waName = returning ? `(חוזר) ${lead.name}` : lead.name;
  const bodyParams = [waName, phoneParam, serviceParam, cityParam, sourceParam];
  const title = returning ? RETURNING_LEAD_TITLE : "ליד חדש נכנס";

  const freeText = `${returning ? `${RETURNING_LEAD_TITLE}!` : "ליד חדש נכנס לפטרה!"}\n\nשם: ${lead.name}\nטלפון: ${phoneParam}\nשירות: ${serviceParam}\nאזור: ${cityParam}\nמקור: ${sourceParam}${returning ? `\nשלב: ${input.stageName || "לא ידוע"}` : ""}\n\nכנס לניהול הלידים בפטרה לפרטים.`;

  // ── Channel 1: WhatsApp (template chain, then free-form) ──────────────────
  const extraPhones = Array.isArray(featureOverrides?.lead_notification_phones)
    ? (featureOverrides!.lead_notification_phones as string[])
    : [];
  const uniquePhones = [...new Set(
    [...(businessPhone ? [businessPhone] : []), ...extraPhones]
      .map(toWhatsAppPhone)
      .filter((p): p is string => !!p)
  )];

  const whatsappSends = uniquePhones.map(async (p) => {
    try {
      for (const templateName of LEAD_TEMPLATES) {
        const res = await sendWhatsAppTemplate({ to: p, templateName, bodyParams, businessId, context: "lead_alert" });
        if (res.success) {
          // AllDog → its sales rep: kept for the WhatsApp-failure fallback (flag ALLDOG_STAFF_ALERT_FALLBACK_ENABLED).
          const { rememberLeadAlertForRep } = await import("@/lib/alldog/staff-alert");
          const { maskPhone } = await import("@/lib/whatsapp-failure");
          await rememberLeadAlertForRep({
            businessId,
            toPhone: p,
            wamid: res.messageSid,
            content: {
              title: returning ? RETURNING_LEAD_TITLE : "ליד חדש נכנס",
              who: `${lead.name} · ${phoneParam}`,
              maskedWho: `${lead.name} · ${maskPhone(lead.phone)}`,
              details: `שירות: ${serviceParam} · אזור: ${cityParam} · מקור: ${sourceParam}${stageLine}`,
              url: `${(process.env.APP_URL || "https://petra-app.com").replace(/\/$/, "")}/leads`,
            },
          }).catch(() => {});
          return;
        }
        console.error(`[lead-alert] template ${templateName} failed for`, p, "-", res.error);
      }
      const freeform = await sendWhatsAppMessage({ to: p, body: freeText, businessId, context: "lead_alert" });
      if (!freeform.success) console.error("[lead-alert] free-form fallback failed for", p, "-", freeform.error);
    } catch (err) {
      console.error("[lead-alert] WhatsApp send threw for", p, err);
    }
  });

  // ── Channels 2+3: email + in-app bell for the business owners ─────────────
  const ownersAndBell = (async () => {
    try {
      const owners = await prisma.businessUser.findMany({
        where: { businessId, role: "owner", isActive: true },
        select: { userId: true, user: { select: { email: true } } },
      });
      if (owners.length === 0) return;

      // In-app notification (bell) — always works, no external dependency
      await prisma.notification.createMany({
        data: owners.filter((o) => !input.skipBellUserIds?.includes(o.userId)).map((o) => ({
          userId: o.userId,
          title,
          message: `${lead.name} · ${phoneParam} · ${serviceParam}${stageLine}`,
          actionUrl: "/leads",
        })),
      });

      // Email via Resend
      const apiKey = process.env.RESEND_API_KEY;
      const emails = owners.map((o) => o.user.email).filter(Boolean);
      if (apiKey && emails.length > 0) {
        const safe = {
          name: escapeHtml(lead.name), phone: escapeHtml(phoneParam),
          service: escapeHtml(serviceParam), city: escapeHtml(cityParam),
          source: escapeHtml(sourceParam),
        };
        const html = `
          <div dir="rtl" style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px; background: #f8fafc; border-radius: 12px;">
            <div style="background: #1e293b; padding: 20px 24px; border-radius: 8px 8px 0 0; text-align: center;">
              <h2 style="color: #fb923c; margin: 0; font-size: 20px;">🐾 ${returning ? RETURNING_LEAD_TITLE : "ליד חדש נכנס לפטרה"}</h2>
            </div>
            <div style="background: #ffffff; padding: 24px; border-radius: 0 0 8px 8px; border: 1px solid #e2e8f0;">
              <table style="width: 100%; border-collapse: collapse;">
                <tr style="border-bottom: 1px solid #f1f5f9;"><td style="padding: 8px 4px; color: #64748b; font-size: 13px; width: 110px;">שם</td><td style="padding: 8px 4px; color: #1e293b; font-weight: 600;">${safe.name}</td></tr>
                <tr style="border-bottom: 1px solid #f1f5f9;"><td style="padding: 8px 4px; color: #64748b; font-size: 13px;">טלפון</td><td style="padding: 8px 4px; color: #1e293b;">${safe.phone}</td></tr>
                <tr style="border-bottom: 1px solid #f1f5f9;"><td style="padding: 8px 4px; color: #64748b; font-size: 13px;">שירות מבוקש</td><td style="padding: 8px 4px; color: #1e293b;">${safe.service}</td></tr>
                <tr style="border-bottom: 1px solid #f1f5f9;"><td style="padding: 8px 4px; color: #64748b; font-size: 13px;">אזור</td><td style="padding: 8px 4px; color: #1e293b;">${safe.city}</td></tr>
                <tr><td style="padding: 8px 4px; color: #64748b; font-size: 13px;">מקור</td><td style="padding: 8px 4px; color: #1e293b;">${safe.source}</td></tr>${returning ? `
                <tr><td style="padding: 8px 4px; color: #64748b; font-size: 13px;">שלב</td><td style="padding: 8px 4px; color: #1e293b;">${escapeHtml(input.stageName || "לא ידוע")}</td></tr>` : ""}
              </table>
              <div style="margin-top: 20px; text-align: center;">
                <a href="https://petra-app.com/leads" style="display: inline-block; background: #f97316; color: #ffffff; padding: 10px 24px; border-radius: 8px; text-decoration: none; font-weight: 600;">לניהול הלידים</a>
              </div>
            </div>
          </div>`;
        const res = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            from: process.env.EMAIL_FROM || "Petra <noreply@petra-app.com>",
            to: emails,
            subject: returning ? `${RETURNING_LEAD_TITLE}: ${lead.name}` : `ליד חדש: ${lead.name}`,
            html,
          }),
        });
        if (!res.ok) console.error("[lead-alert] email send failed:", await res.text());
      }
    } catch (err) {
      console.error("[lead-alert] email/bell channel failed:", err);
    }
  })();

  await Promise.allSettled([...whatsappSends, ownersAndBell]);
}

/**
 * The same "ליד חדש נכנס" alert for leads created outside POST /api/leads and the lead
 * webhook (which call sendLeadAlert themselves), e.g. the AllDog WhatsApp bot.
 * Same gate as the route: the business's `lead_notifications` feature (PRO+, overrides win).
 * Never throws.
 */
export async function alertNewLeadIfEnabled(
  businessId: string,
  lead: LeadAlertInput["lead"],
  opts: { skipBellUserIds?: string[]; kind?: "new" | "returning"; stageName?: string | null } = {},
): Promise<void> {
  try {
    const { hasFeatureWithOverrides } = await import("@/lib/feature-flags");
    const business = await prisma.business.findUnique({
      where: { id: businessId },
      select: { tier: true, phone: true, featureOverrides: true },
    });
    if (!business) return;
    const overrides = (business.featureOverrides as Record<string, unknown> | null) ?? null;
    if (!hasFeatureWithOverrides(business.tier ?? "free", "lead_notifications", overrides as Record<string, boolean> | null)) return;
    await sendLeadAlert({ businessId, businessPhone: business.phone ?? null, featureOverrides: overrides, lead, skipBellUserIds: opts.skipBellUserIds, kind: opts.kind, stageName: opts.stageName });
  } catch (err) {
    console.error("[lead-alert] alertNewLeadIfEnabled failed:", err);
  }
}
