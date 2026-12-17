/**
 * Email service powered by Resend.
 * Used for transactional emails (welcome, password reset, etc.)
 */

import type { ResolvedBranding } from "@/lib/verticals/branding";
import { Resend } from "resend";

/** Escapes user-controlled strings before inserting into HTML email templates. */
function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}

/** Lazy-initialized Resend client (avoids build-time error when API key is missing). */
let _resend: Resend | null = null;
function getResend(): Resend {
  if (!_resend) {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      throw new Error("RESEND_API_KEY is not set — cannot send emails");
    }
    _resend = new Resend(apiKey);
  }
  return _resend;
}

function getFromEmail(): string {
  return process.env.EMAIL_FROM || "Petra <onboarding@resend.dev>";
}

/** "Petra <a@b>" + "סטודיו נועה" → "סטודיו נועה <a@b>" (quotes / angle brackets stripped). */
export function withDisplayName(from: string, name: string): string {
  const address = /<([^>]+)>/.exec(from)?.[1] ?? from.trim();
  const safe = name.replace(/["<>\r\n]/g, "").trim().slice(0, 80);
  return safe ? `"${safe}" <${address}>` : from;
}

// ─── Brand email wrapper helpers ────────────────────────────────────────────

export function brandHeader(branding?: ResolvedBranding | null): string {
  // Verticals phase 3: a "generic" business's customer e-mails carry its own name, logo
  // and colour. No branding / dogs → the Petra header, byte-for-byte as before.
  if (branding?.enabled) {
    const c = escapeHtml(branding.primaryColor);
    const logo = /^https:\/\//.test(branding.logoUrl)
      ? `<img src="${escapeHtml(branding.logoUrl)}" alt="${escapeHtml(branding.name)}" width="64" height="64" style="display:block;margin:0 auto 12px;border-radius:12px;object-fit:cover;" />`
      : "";
    return `
        <div style="background:${c};padding:32px 24px;text-align:center;border-radius:12px 12px 0 0;">
          ${logo}
          <h1 style="color:#fff;margin:0;font-size:28px;font-weight:800;">${escapeHtml(branding.name)}</h1>
        </div>`;
  }
  return `
        <div style="background:linear-gradient(135deg,#f97316,#fb923c);padding:32px 24px;text-align:center;border-radius:12px 12px 0 0;">
          <img src="https://petra-app.com/petra-logo.png" alt="Petra" width="64" height="64" style="display:block;margin:0 auto 12px;border-radius:12px;" />
          <h1 style="color:#fff;margin:0;font-size:28px;font-weight:800;">Petra</h1>
          <p style="color:rgba(255,255,255,0.9);margin:8px 0 0;font-size:14px;">ניהול עסקי חיות מחמד</p>
        </div>`;
}

export function brandFooter(branding?: ResolvedBranding | null): string {
  if (branding?.enabled) {
    return `
        <div style="background:#f8fafc;padding:16px 24px;text-align:center;border-radius:0 0 12px 12px;border-top:1px solid #e2e8f0;">
          <p style="margin:0;font-size:12px;color:#94a3b8;">${escapeHtml(branding.name)}</p>
        </div>`;
  }
  return `
        <div style="background:#f8fafc;padding:16px 24px;text-align:center;border-radius:0 0 12px 12px;border-top:1px solid #e2e8f0;">
          <p style="margin:0;font-size:12px;color:#94a3b8;">Petra — ניהול עסקי חיות מחמד — <a href="https://petra-app.com" style="color:#f97316;text-decoration:none;">petra-app.com</a></p>
        </div>`;
}

/**
 * Markers for e-mails built before the business's branding is known (cron helpers):
 * build with the markers, then `applyEmailBranding(html, branding)` right before sending.
 * Without branding (or for a dogs business) the result is the Petra header/footer.
 */
export const EMAIL_BRAND_HEADER = "<!--petra:brand-header-->";
export const EMAIL_BRAND_FOOTER = "<!--petra:brand-footer-->";

export function applyEmailBranding(html: string, branding?: ResolvedBranding | null): string {
  return html.split(EMAIL_BRAND_HEADER).join(brandHeader(branding)).split(EMAIL_BRAND_FOOTER).join(brandFooter(branding));
}

// ─── Checkout Welcome Email (immediate-payment checkout-first flow) ──────────

export interface CheckoutWelcomeEmailParams {
  to: string;
  name: string;
  tierName: string;
  tierPrice: number;
  tempPassword: string;
}

export async function sendCheckoutWelcomeEmail(params: CheckoutWelcomeEmailParams): Promise<void> {
  const resend = getResend();
  const appUrl = process.env.APP_URL || "https://petra-app.com";
  const loginUrl = `${appUrl}/login`;

  const { to, name, tierName, tierPrice, tempPassword } = params;
  const safeName = escapeHtml(name);
  const safeTo   = escapeHtml(to);
  const safeTier = escapeHtml(tierName);
  const safePass = escapeHtml(tempPassword);

  await resend.emails.send({
    from: getFromEmail(),
    to,
    subject: `\u200Fהמנוי שלך ב-Petra פעיל — פרטי הכניסה`,
    html: `
      <div dir="rtl" style="font-family:'Segoe UI',Arial,sans-serif;max-width:520px;margin:0 auto;color:#1e293b;background:#ffffff;">
        ${brandHeader()}

        <!-- Body -->
        <div style="padding:32px 24px;background:#fff;">
          <h2 style="font-size:20px;margin:0 0 8px;color:#0f172a;">שלום ${safeName}!</h2>
          <p style="color:#475569;font-size:15px;line-height:1.6;margin:0 0 24px;">
            החשבון שלך ב-Petra נוצר בהצלחה.<br/>
            <strong>המנוי שלך למסלול ${safeTier} פעיל</strong> — ניתן להתחיל לעבוד עכשיו.
          </p>

          <!-- Credentials box -->
          <div style="background:#fff7ed;border:2px solid #f97316;border-radius:12px;padding:20px 24px;margin:0 0 24px;">
            <p style="font-size:13px;font-weight:700;color:#9a3412;letter-spacing:0.05em;margin:0 0 14px;">פרטי כניסה למערכת</p>
            <table style="width:100%;border-collapse:collapse;">
              <tr>
                <td style="padding:8px 0;color:#64748b;font-size:14px;width:70px;">אימייל</td>
                <td style="padding:8px 0;font-size:15px;font-weight:700;color:#0f172a;">${safeTo}</td>
              </tr>
              <tr>
                <td style="padding:8px 0;color:#64748b;font-size:14px;">סיסמה</td>
                <td style="padding:8px 0;">
                  <code style="background:#1e293b;color:#f8fafc;font-size:16px;font-weight:700;padding:6px 14px;border-radius:6px;font-family:monospace;letter-spacing:0.08em;">${safePass}</code>
                </td>
              </tr>
            </table>
          </div>

          <!-- CTA Button -->
          <div style="text-align:center;margin:0 0 24px;">
            <a href="${loginUrl}" style="display:inline-block;background:#f97316;color:#fff;font-size:16px;font-weight:700;padding:14px 40px;border-radius:12px;text-decoration:none;">
              ← כניסה למערכת
            </a>
          </div>

          <!-- Change password note -->
          <div style="background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:12px 16px;margin:0 0 24px;">
            <p style="margin:0;font-size:13px;color:#92400e;">
              <strong>מומלץ:</strong> לשנות את הסיסמה הזמנית בכניסה הראשונה —<br/>
              הגדרות ← פרטי משתמש ← שינוי סיסמה
            </p>
          </div>

          <!-- Subscription info -->
          <div style="border-top:1px solid #e2e8f0;padding-top:20px;">
            <p style="font-size:13px;color:#64748b;margin:0 0 8px;">
              המנוי פעיל מיד, חידוש אוטומטי ₪${tierPrice}/חודש<br/>
              ביטול בכל עת: הגדרות ← ניהול מנוי, ללא קנסות
            </p>
          </div>
        </div>

        ${brandFooter()}
      </div>
    `,
  });
}

// ─── Upgrade Confirmation Email (existing user upgraded plan) ────────────────

export interface UpgradeConfirmationEmailParams {
  to: string;
  name: string;
  tierName: string;
  tierPrice: number;
}

export async function sendUpgradeConfirmationEmail(params: UpgradeConfirmationEmailParams): Promise<void> {
  const resend = getResend();
  const appUrl = process.env.APP_URL || "https://petra-app.com";
  const dashboardUrl = `${appUrl}/dashboard`;

  const { to, name, tierName, tierPrice } = params;
  const safeName = escapeHtml(name);
  const safeTier = escapeHtml(tierName);

  await resend.emails.send({
    from: getFromEmail(),
    to,
    subject: `\u200Fהמנוי שלך שודרג למסלול ${safeTier} — Petra`,
    html: `
      <div dir="rtl" style="font-family:'Segoe UI',Arial,sans-serif;max-width:520px;margin:0 auto;color:#1e293b;background:#ffffff;">
        ${brandHeader()}

        <!-- Body -->
        <div style="padding:32px 24px;background:#fff;">
          <h2 style="font-size:20px;margin:0 0 8px;color:#0f172a;">שלום ${safeName}!</h2>
          <p style="color:#475569;font-size:15px;line-height:1.6;margin:0 0 24px;">
            המנוי שלך שודרג בהצלחה.<br/>
            <strong>מסלול ${safeTier} פעיל עכשיו</strong> — כל התכונות החדשות זמינות לך מיד.
          </p>

          <!-- Plan info box -->
          <div style="background:#fff7ed;border:2px solid #f97316;border-radius:12px;padding:20px 24px;margin:0 0 24px;text-align:center;">
            <p style="font-size:13px;font-weight:700;color:#9a3412;letter-spacing:0.05em;margin:0 0 8px;">המסלול שלך</p>
            <p style="font-size:24px;font-weight:800;color:#0f172a;margin:0 0 4px;">${safeTier}</p>
            <p style="font-size:14px;color:#64748b;margin:0;">₪${tierPrice} לחודש</p>
          </div>

          <!-- CTA Button -->
          <div style="text-align:center;margin:0 0 24px;">
            <a href="${dashboardUrl}" style="display:inline-block;background:#f97316;color:#fff;font-size:16px;font-weight:700;padding:14px 40px;border-radius:12px;text-decoration:none;">
              ← המשך לדאשבורד
            </a>
          </div>

          <!-- Subscription info -->
          <div style="border-top:1px solid #e2e8f0;padding-top:20px;">
            <p style="font-size:13px;color:#64748b;margin:0 0 8px;">
              המנוי מתחדש אוטומטית כל חודש, ₪${tierPrice}/חודש<br/>
              ביטול בכל עת: הגדרות ← ניהול מנוי, ללא קנסות
            </p>
          </div>
        </div>

        ${brandFooter()}
      </div>
    `,
  });
}

// ─── Generic email sender ────────────────────────────────────────────────────

export async function sendEmail(params: { to: string; subject: string; html: string; fromName?: string | null }): Promise<void> {
  const resend = getResend();
  await resend.emails.send({
    // fromName (verticals phase 3): a "generic" business's customer mail shows its own
    // sender name; the address stays the platform's verified sender.
    from: params.fromName ? withDisplayName(getFromEmail(), params.fromName) : getFromEmail(),
    to: params.to,
    subject: params.subject,
    html: params.html,
  });
}

// ─── Welcome Email ──────────────────────────────────────────────────────────────

export interface WelcomeEmailParams {
  to: string;
  name: string;
  tempPassword: string;
  businessName: string;
}

export async function sendWelcomeEmail(params: WelcomeEmailParams): Promise<void> {
  const loginUrl = `${process.env.APP_URL || "http://localhost:3000"}/login`;

  const { error } = await getResend().emails.send({
    from: getFromEmail(),
    to: params.to,
    subject: `\u200Fברוכים הבאים ל-Petra — החשבון שלך מוכן`,
    html: buildWelcomeHtml(params, loginUrl),
  });

  if (error) {
    throw new Error(`Resend email failed: ${error.message}`);
  }
}

// ─── Password Reset Email ────────────────────────────────────────────────────

export interface PasswordResetEmailParams {
  to: string;
  name: string;
  resetUrl: string | null;
  isGoogleAccount?: boolean;
}

export async function sendPasswordResetEmail(
  params: PasswordResetEmailParams
): Promise<void> {
  const subject = params.isGoogleAccount
    ? `\u200Fבקשת איפוס סיסמה — חשבון Google`
    : `\u200Fאיפוס סיסמה ל-Petra`;
  const { error } = await getResend().emails.send({
    from: getFromEmail(),
    to: params.to,
    subject,
    html: buildPasswordResetHtml(params),
  });

  if (error) {
    throw new Error(`Resend email failed: ${error.message}`);
  }
}

function buildPasswordResetHtml(params: PasswordResetEmailParams): string {
  const appUrl = process.env.APP_URL || "http://localhost:3000";
  const safeName = escapeHtml(params.name);

  if (params.isGoogleAccount) {
    return `
      <div dir="rtl" style="font-family:'Segoe UI',Arial,sans-serif;max-width:520px;margin:0 auto;color:#1e293b;background:#ffffff;">
        ${brandHeader()}

        <div style="padding:32px 24px;background:#fff;">
          <h2 style="font-size:20px;margin:0 0 8px;color:#0f172a;">שלום ${safeName}!</h2>
          <p style="color:#475569;font-size:15px;line-height:1.6;margin:0 0 24px;">
            קיבלנו בקשה לאיפוס סיסמה עבור החשבון שלך, אך החשבון שלך מחובר דרך Google ואין לו סיסמה עצמאית.
          </p>

          <div style="background:#fff7ed;border:2px solid #f97316;border-radius:12px;padding:20px 24px;margin:0 0 24px;">
            <p style="font-size:14px;font-weight:700;color:#9a3412;margin:0;">
              על מנת להתחבר, השתמש בכפתור "התחברות עם Google" בדף הכניסה.
            </p>
          </div>

          <div style="text-align:center;margin:0 0 24px;">
            <a href="${appUrl}/login" style="display:inline-block;background:#f97316;color:#fff;font-size:16px;font-weight:700;padding:14px 40px;border-radius:12px;text-decoration:none;">
              ← לדף הכניסה
            </a>
          </div>
        </div>

        ${brandFooter()}
      </div>`;
  }

  const safeResetUrl = params.resetUrl || "";

  return `
      <div dir="rtl" style="font-family:'Segoe UI',Arial,sans-serif;max-width:520px;margin:0 auto;color:#1e293b;background:#ffffff;">
        ${brandHeader()}

        <div style="padding:32px 24px;background:#fff;">
          <h2 style="font-size:20px;margin:0 0 8px;color:#0f172a;">שלום ${safeName}!</h2>
          <p style="color:#475569;font-size:15px;line-height:1.6;margin:0 0 24px;">
            קיבלנו בקשה לאיפוס הסיסמה שלך.
          </p>

          <div style="background:#fff7ed;border:2px solid #f97316;border-radius:12px;padding:20px 24px;margin:0 0 24px;text-align:center;">
            <p style="font-size:14px;font-weight:700;color:#9a3412;margin:0 0 16px;">הלינק בתוקף ל-60 דקות בלבד</p>
            <a href="${safeResetUrl}" style="display:inline-block;background:#f97316;color:#fff;font-size:16px;font-weight:700;padding:14px 40px;border-radius:12px;text-decoration:none;">
              ← איפוס סיסמה
            </a>
          </div>

          <div style="background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:12px 16px;margin:0 0 24px;">
            <p style="margin:0 0 8px;font-size:13px;color:#92400e;">
              אם הלינק לא עובד, העתק את הכתובת הבאה לדפדפן:
            </p>
            <p style="margin:0;font-size:12px;color:#0f172a;word-break:break-all;" dir="ltr">${safeResetUrl}</p>
          </div>

          <div style="border-top:1px solid #e2e8f0;padding-top:20px;">
            <p style="font-size:13px;color:#64748b;margin:0;">
              לא ביקשת לאפס את הסיסמה? אפשר להתעלם מהמייל הזה. הסיסמה לא תשתנה.
            </p>
          </div>
        </div>

        ${brandFooter()}
      </div>`;
}

// ─── Team Invitation Email ───────────────────────────────────────────────────

export interface TeamInvitationEmailParams {
  to: string;
  name: string;
  businessName: string;
  role: string;
  inviterName: string;
  /** /invite?token=… — the invitee confirms joining there. */
  inviteUrl: string;
  /** The email already has a Petra account: confirm only, no new password. */
  hasAccount: boolean;
  expiresInDays: number;
}

const ROLE_LABELS_HE: Record<string, string> = {
  owner: "בעלים",
  manager: "מנהל",
  user: "עובד",
  volunteer: "מתנדב",
};

/** Free-text names go into the subject line — no line breaks, bounded length. */
function oneLine(text: string): string {
  return text.replace(/[\r\n\t]+/g, " ").trim().slice(0, 80);
}

export async function sendTeamInvitationEmail(params: TeamInvitationEmailParams): Promise<void> {
  const roleLabel = ROLE_LABELS_HE[params.role] || params.role;
  const safeName = escapeHtml(params.name);
  const safeInviter = escapeHtml(params.inviterName);
  const safeBusiness = escapeHtml(params.businessName);
  const safeTo = escapeHtml(params.to);
  const safeUrl = escapeHtml(params.inviteUrl);

  const steps = params.hasAccount
    ? `כבר יש לך חשבון בפטרה עם <strong dir="ltr">${safeTo}</strong>. לחיצה על הכפתור מאשרת את ההצטרפות — אחר כך נכנסים עם הסיסמה הרגילה שלך.`
    : `בלחיצה על הכפתור תאשר/י את ההצטרפות ותבחר/י סיסמה משלך. שם המשתמש שלך: <strong dir="ltr">${safeTo}</strong>.`;

  const { error } = await getResend().emails.send({
    from: getFromEmail(),
    to: params.to,
    subject: `\u200F${oneLine(params.inviterName)} הזמין/ה אותך להצטרף ל-${oneLine(params.businessName)} בפטרה`,
    html: `
      <div dir="rtl" style="font-family:'Segoe UI',Arial,sans-serif;max-width:520px;margin:0 auto;color:#1e293b;background:#ffffff;">
        ${brandHeader()}

        <div style="padding:32px 24px;background:#fff;">
          <h2 style="font-size:20px;margin:0 0 8px;color:#0f172a;">שלום ${safeName}!</h2>
          <p style="color:#475569;font-size:15px;line-height:1.6;margin:0 0 16px;">
            ${safeInviter} הוסיף/ה אותך לצוות של <strong>${safeBusiness}</strong> בתפקיד <strong>${roleLabel}</strong>.
          </p>
          <p style="color:#475569;font-size:15px;line-height:1.6;margin:0 0 24px;">${steps}</p>

          <!-- CTA Button -->
          <div style="text-align:center;margin:0 0 24px;">
            <a href="${safeUrl}" style="display:inline-block;background:#f97316;color:#fff;font-size:16px;font-weight:700;padding:14px 40px;border-radius:12px;text-decoration:none;">
              אישור הצטרפות
            </a>
          </div>

          <div style="background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:12px 16px;margin:0 0 24px;">
            <p style="margin:0;font-size:13px;color:#92400e;">
              הקישור אישי ותקף ל-${params.expiresInDays} ימים. אל תעביר/י אותו לאחרים.
            </p>
          </div>

          <div style="border-top:1px solid #e2e8f0;padding-top:20px;">
            <p style="font-size:13px;color:#64748b;margin:0;">
              לא מכיר/ה את ${safeBusiness}? אפשר להתעלם מההודעה — בלי אישור לא נוצרת גישה.
            </p>
          </div>
        </div>

        ${brandFooter()}
      </div>`,
  });

  if (error) {
    throw new Error(`Resend email failed: ${error.message}`);
  }
}

// ─── Support Ticket Email ────────────────────────────────────────────────────

export interface SupportTicketEmailParams {
  ticketId: string;
  businessName: string;
  userEmail: string;
  title: string;
  description: string;
  pageUrl?: string | null;
  adminUrl: string;
  screenshotBase64?: string | null;
}

export async function sendSupportTicketEmail(
  params: SupportTicketEmailParams
): Promise<void> {
  // Parse screenshot attachment if provided
  let attachments: { filename: string; content: Buffer }[] | undefined;
  if (params.screenshotBase64) {
    const match = params.screenshotBase64.match(/^data:image\/(\w+);base64,(.+)$/);
    if (match) {
      const ext = match[1];
      const data = Buffer.from(match[2], "base64");
      attachments = [{ filename: `screenshot.${ext}`, content: data }];
    }
  }

  const { error } = await getResend().emails.send({
    from: getFromEmail(),
    to: "info@petra-app.com",
    subject: `\u200Fפנייה חדשה מ-${params.businessName}: ${params.title}`,
    html: buildSupportTicketHtml(params),
    ...(attachments ? { attachments } : {}),
  });
  if (error) {
    throw new Error(`Resend email failed: ${error.message}`);
  }
}

// ─── Monthly charge failed → business owner ──────────────────────────────────

export async function sendPaymentFailedEmail(params: { to: string; name: string | null; lapseDate: string; updateUrl: string }): Promise<void> {
  const safeName = params.name ? escapeHtml(params.name) : "";
  const { error } = await getResend().emails.send({
    from: getFromEmail(),
    to: params.to,
    replyTo: "info@petra-app.com",
    subject: "\u200Fהחיוב החודשי של מנוי פטרה לא עבר — נא לעדכן אמצעי תשלום",
    html: `
      <div dir="rtl" style="font-family:'Segoe UI',Arial,sans-serif;max-width:520px;margin:0 auto;color:#1e293b;background:#ffffff;">
        ${brandHeader()}
        <div style="padding:32px 24px;background:#fff;">
          <h2 style="font-size:20px;margin:0 0 8px;color:#0f172a;">שלום${safeName ? ` ${safeName}` : ""},</h2>
          <p style="color:#475569;font-size:15px;line-height:1.7;margin:0 0 16px;">
            לא הצלחנו לחייב את כרטיס האשראי עבור המנוי החודשי שלך בפטרה.
            כדי שהמנוי ימשיך כרגיל ולא יעבור למסלול החינמי ב-<b>${escapeHtml(params.lapseDate)}</b>, צריך לעדכן אמצעי תשלום.
          </p>
          <p style="color:#475569;font-size:14px;line-height:1.7;margin:0 0 24px;">העדכון לוקח דקה ולא מחייב אותך עכשיו — החיוב הבא יתבצע במועד הרגיל.</p>
          <div style="text-align:center;margin:0 0 16px;">
            <a href="${params.updateUrl}" style="display:inline-block;background:#f97316;color:#fff;font-size:16px;font-weight:700;padding:14px 40px;border-radius:12px;text-decoration:none;">עדכון אמצעי תשלום</a>
          </div>
          <p style="color:#94a3b8;font-size:13px;text-align:center;margin:0;">שאלות? פשוט השיבו למייל הזה.</p>
        </div>
        ${brandFooter()}
      </div>`,
  });
  if (error) throw new Error(`Resend email failed: ${error.message}`);
}

/** A card update was opened but never finished — the old card still can't be billed. */
export async function sendCardUpdateReminderEmail(params: { to: string; name: string | null; updateUrl: string }): Promise<void> {
  const safeName = params.name ? escapeHtml(params.name) : "";
  const { error } = await getResend().emails.send({
    from: getFromEmail(),
    to: params.to,
    replyTo: "info@petra-app.com",
    subject: "\u200Fעדכון אמצעי התשלום בפטרה לא הושלם",
    html: `
      <div dir="rtl" style="font-family:'Segoe UI',Arial,sans-serif;max-width:520px;margin:0 auto;color:#1e293b;background:#ffffff;">
        ${brandHeader()}
        <div style="padding:32px 24px;background:#fff;">
          <h2 style="font-size:20px;margin:0 0 8px;color:#0f172a;">שלום${safeName ? ` ${safeName}` : ""},</h2>
          <p style="color:#475569;font-size:15px;line-height:1.7;margin:0 0 16px;">
            התחלת לעדכן את כרטיס האשראי למנוי פטרה, אבל העדכון לא הושלם והכרטיס החדש לא נשמר.
            כדי שהמנוי ימשיך בלי הפסקה, כדאי להשלים את העדכון.
          </p>
          <p style="color:#475569;font-size:14px;line-height:1.7;margin:0 0 24px;">העדכון לוקח דקה ולא מחייב אותך עכשיו.</p>
          <div style="text-align:center;margin:0 0 16px;">
            <a href="${params.updateUrl}" style="display:inline-block;background:#f97316;color:#fff;font-size:16px;font-weight:700;padding:14px 40px;border-radius:12px;text-decoration:none;">השלמת עדכון אמצעי תשלום</a>
          </div>
          <p style="color:#94a3b8;font-size:13px;text-align:center;margin:0;">שאלות? פשוט השיבו למייל הזה.</p>
        </div>
        ${brandFooter()}
      </div>`,
  });
  if (error) throw new Error(`Resend email failed: ${error.message}`);
}

// ─── Support reply → customer ────────────────────────────────────────────────

export interface SupportReplyEmailParams {
  to: string;
  name: string | null;
  ticketTitle: string;
  reply: string;
  resolved: boolean;
  ticketUrl: string;
}

/** The Petra team answered a support ticket — sent to the member who opened it. */
export async function sendSupportReplyEmail(params: SupportReplyEmailParams): Promise<void> {
  const safeName = params.name ? escapeHtml(params.name) : "";
  const { error } = await getResend().emails.send({
    from: getFromEmail(),
    to: params.to,
    replyTo: "info@petra-app.com",
    subject: `\u200Fתשובה לפנייה שלך: ${params.ticketTitle.replace(/[\r\n\t]+/g, " ").slice(0, 80)}`,
    html: `
      <div dir="rtl" style="font-family:'Segoe UI',Arial,sans-serif;max-width:520px;margin:0 auto;color:#1e293b;background:#ffffff;">
        ${brandHeader()}
        <div style="padding:32px 24px;background:#fff;">
          <h2 style="font-size:20px;margin:0 0 8px;color:#0f172a;">שלום${safeName ? ` ${safeName}` : ""},</h2>
          <p style="color:#475569;font-size:15px;line-height:1.6;margin:0 0 20px;">
            צוות פטרה ענה לפנייה שלך: <b>${escapeHtml(params.ticketTitle)}</b>
          </p>
          <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:16px 20px;margin:0 0 24px;white-space:pre-wrap;font-size:15px;color:#334155;line-height:1.7;">${escapeHtml(params.reply)}</div>
          ${params.resolved ? `<p style="color:#15803d;font-size:14px;margin:0 0 20px;">סימנו את הפנייה כטופלה. אם משהו עדיין לא עובד — פשוט השיבו בפנייה והיא תיפתח מחדש.</p>` : ""}
          <div style="text-align:center;margin:0 0 16px;">
            <a href="${params.ticketUrl}" style="display:inline-block;background:#f97316;color:#fff;font-size:16px;font-weight:700;padding:14px 40px;border-radius:12px;text-decoration:none;">
              לצפייה בפנייה ולהשבה
            </a>
          </div>
          <p style="color:#94a3b8;font-size:13px;text-align:center;margin:0;">כל היסטוריית הטיפול נמצאת במערכת, תחת "הפניות שלי".</p>
        </div>
        ${brandFooter()}
      </div>`,
  });
  if (error) throw new Error(`Resend email failed: ${error.message}`);
}

function buildSupportTicketHtml(params: SupportTicketEmailParams): string {
  const safeBusiness = escapeHtml(params.businessName);
  const safeEmail = escapeHtml(params.userEmail);
  const safeTitle = escapeHtml(params.title);
  const safeDesc = escapeHtml(params.description);
  const safeTicketId = escapeHtml(params.ticketId.slice(-8));

  return `
      <div dir="rtl" style="font-family:'Segoe UI',Arial,sans-serif;max-width:520px;margin:0 auto;color:#1e293b;background:#ffffff;">
        ${brandHeader()}

        <div style="padding:32px 24px;background:#fff;">
          <h2 style="font-size:20px;margin:0 0 8px;color:#0f172a;">פנייה חדשה למערכת</h2>
          <p style="color:#475569;font-size:15px;line-height:1.6;margin:0 0 24px;">
            כרטיס #${safeTicketId}
          </p>

          <!-- Ticket details box -->
          <div style="background:#fff7ed;border:2px solid #f97316;border-radius:12px;padding:20px 24px;margin:0 0 24px;">
            <table style="width:100%;border-collapse:collapse;">
              <tr>
                <td style="padding:8px 0;color:#9a3412;font-size:14px;font-weight:700;width:80px;vertical-align:top;">עסק</td>
                <td style="padding:8px 0;font-size:14px;color:#0f172a;">${safeBusiness}</td>
              </tr>
              <tr>
                <td style="padding:8px 0;color:#9a3412;font-size:14px;font-weight:700;vertical-align:top;">מייל</td>
                <td style="padding:8px 0;font-size:14px;color:#0f172a;" dir="ltr">${safeEmail}</td>
              </tr>
              <tr>
                <td style="padding:8px 0;color:#9a3412;font-size:14px;font-weight:700;vertical-align:top;">כותרת</td>
                <td style="padding:8px 0;font-size:14px;color:#0f172a;">${safeTitle}</td>
              </tr>
              ${params.pageUrl ? `<tr>
                <td style="padding:8px 0;color:#9a3412;font-size:14px;font-weight:700;vertical-align:top;">דף</td>
                <td style="padding:8px 0;font-size:12px;color:#475569;" dir="ltr">${escapeHtml(params.pageUrl)}</td>
              </tr>` : ""}
            </table>
          </div>

          <!-- Description -->
          <div style="background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:16px;margin:0 0 24px;white-space:pre-wrap;font-size:14px;color:#334155;line-height:1.6;">${safeDesc}</div>

          <!-- CTA Button -->
          <div style="text-align:center;margin:0 0 24px;">
            <a href="${params.adminUrl}" style="display:inline-block;background:#f97316;color:#fff;font-size:16px;font-weight:700;padding:14px 40px;border-radius:12px;text-decoration:none;">
              ← פתח בממשק הניהול
            </a>
          </div>
        </div>

        ${brandFooter()}
      </div>`;
}

function buildWelcomeHtml(params: WelcomeEmailParams, loginUrl: string): string {
  const safeName = escapeHtml(params.name);
  const safeTo = escapeHtml(params.to);
  const safePass = escapeHtml(params.tempPassword);
  const safeBusiness = escapeHtml(params.businessName);

  return `
      <div dir="rtl" style="font-family:'Segoe UI',Arial,sans-serif;max-width:520px;margin:0 auto;color:#1e293b;background:#ffffff;">
        ${brandHeader()}

        <div style="padding:32px 24px;background:#fff;">
          <h2 style="font-size:20px;margin:0 0 8px;color:#0f172a;">שלום ${safeName}!</h2>
          <p style="color:#475569;font-size:15px;line-height:1.6;margin:0 0 24px;">
            החשבון שלך ב-Petra נוצר בהצלחה עבור העסק <strong>${safeBusiness}</strong>.
          </p>

          <!-- Credentials box -->
          <div style="background:#fff7ed;border:2px solid #f97316;border-radius:12px;padding:20px 24px;margin:0 0 24px;">
            <p style="font-size:13px;font-weight:700;color:#9a3412;letter-spacing:0.05em;margin:0 0 14px;">פרטי כניסה למערכת</p>
            <table style="width:100%;border-collapse:collapse;">
              <tr>
                <td style="padding:8px 0;color:#64748b;font-size:14px;width:70px;">אימייל</td>
                <td style="padding:8px 0;font-size:15px;font-weight:700;color:#0f172a;">${safeTo}</td>
              </tr>
              <tr>
                <td style="padding:8px 0;color:#64748b;font-size:14px;">סיסמה</td>
                <td style="padding:8px 0;">
                  <code style="background:#1e293b;color:#f8fafc;font-size:16px;font-weight:700;padding:6px 14px;border-radius:6px;font-family:monospace;letter-spacing:0.08em;">${safePass}</code>
                </td>
              </tr>
            </table>
          </div>

          <!-- CTA Button -->
          <div style="text-align:center;margin:0 0 24px;">
            <a href="${loginUrl}" style="display:inline-block;background:#f97316;color:#fff;font-size:16px;font-weight:700;padding:14px 40px;border-radius:12px;text-decoration:none;">
              ← כניסה למערכת
            </a>
          </div>

          <!-- Change password note -->
          <div style="background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:12px 16px;margin:0 0 24px;">
            <p style="margin:0;font-size:13px;color:#92400e;">
              <strong>מומלץ:</strong> לשנות את הסיסמה הזמנית בכניסה הראשונה —<br/>
              הגדרות ← פרטי משתמש ← שינוי סיסמה
            </p>
          </div>
        </div>

        ${brandFooter()}
      </div>`;
}
