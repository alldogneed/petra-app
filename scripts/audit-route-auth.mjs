#!/usr/bin/env node
/**
 * audit-route-auth.mjs
 *
 * Static audit of every API route under src/app/api/route.ts. Each route MUST
 * either:
 *   1. use an authorization helper (requireBusinessAuth, requireTenantPermission,
 *      requirePlatformPermission, verifyCronAuth, getSession with an explicit
 *      `if (!session) return 401` check), OR
 *   2. be on the explicit PUBLIC_ROUTES allowlist below — auth-free public
 *      endpoints (signup, public booking, webhooks).
 *
 * Anything else fails the audit. Exits 1 if violations are found, suitable
 * for use in CI / pre-build hooks. Exits 0 when clean.
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(fileURLToPath(import.meta.url), "..", "..");
const API_DIR = join(ROOT, "src", "app", "api");

// Routes that are intentionally public (no session needed).
// Each entry is the route path relative to src/app/api/, without /route.ts.
const PUBLIC_ROUTES = new Set([
  // ── Auth flow ─────────────────────────────────────────────────────────────
  "auth/login",
  "auth/logout",
  "auth/register",
  "auth/forgot-password",
  "auth/reset-password",
  "auth/invitation", // team invite lookup/accept — token is the credential, STRICT_TOKEN rate limit
  "auth/session",
  "auth/me",
  "auth/2fa/enroll",
  "auth/2fa/verify",
  "auth/2fa/confirm",
  "auth/exit-impersonation",
  "auth/google",
  "auth/google/callback",

  // ── Public booking flow (anonymous customers) ─────────────────────────────
  "book/[slug]",
  "book/[slug]/booking",
  "book/[slug]/customer",
  "book/[slug]/customer-lookup",
  "book/[slug]/slots",
  "booking/availability",
  "booking/slots",
  "booking/book",
  "my-booking/[token]",

  // ── Intake forms (token-protected, no session) ────────────────────────────
  "intake/[token]",
  "intake/[token]/submit",

  // ── Contract signing (token-protected) ────────────────────────────────────
  "sign/[token]",

  // ── CardCom payment redirects (signed by CardCom, no session) ─────────────
  "cardcom/indicator",
  "cardcom/success-redirect",
  "cardcom/create-trial",
  "cardcom/create-checkout",
  "cardcom/checkout-indicator",
  "cardcom/trial-indicator",
  "cardcom/card-update-indicator",

  // ── Cron jobs (auth via verifyCronAuth, but pattern detector below) ───────
  // Listed here so PUBLIC heading shows them clearly. Each must still call
  // verifyCronAuth — the pattern check below enforces that.

  // ── Webhooks (auth in-route via secret/signature) ─────────────────────────
  "webhooks/stripe",
  "webhooks/cardcom",
  "webhooks/paycall",
  "webhooks/invoices",
  "webhooks/lead",
  "webhooks/whatsapp-status",
  "webhooks/alldog-whatsapp",   // AllDog bot — HMAC X-Hub-Signature-256 (ALLDOG_WA_APP_SECRET)
  "webhooks/alldog-meta-leads", // AllDog Meta Lead Ads — HMAC X-Hub-Signature-256 (ALLDOG_WA_APP_SECRET, same app), store-only
  "webhooks/alldog-voice/start", // AllDog voice agent — Bearer ALLDOG_VOICE_AGENT_SECRET (verifyVoiceAgentSecret)
  "webhooks/alldog-voice/init",  // ElevenLabs conversation-initiation webhook — same secret (verifyVoiceInitSecret); without it only empty values go back
  "webhooks/alldog-voice/book",
  "webhooks/alldog-voice/details",
  "webhooks/alldog-voice/end",   // ElevenLabs post-call webhook — HMAC ElevenLabs-Signature (verifyElevenLabsSignature)

  // ── MCP OAuth 2.1 (public by spec: PKCE / refresh-token auth, per-IP rate limits) ──
  // (oauth/authorize uses requireAuth/resolveSession — pattern-detected.)
  "oauth/register",
  "oauth/token",
  "oauth/revoke",

  // ── Internal health/utility ───────────────────────────────────────────────
  "test-notify",

  // ── Service-dog public ID-card (token-protected) ──────────────────────────
  "service-dogs/id-card/[token]",

  // ── Contract sign PDF (token-protected) ───────────────────────────────────
  "sign/[token]/pdf",

  // ── Invoice job processor (cron-style with internal secret) ───────────────
  "invoicing/process-jobs",

  // ── Dog-owner portal (separate auth world — portal-auth.ts) ───────────────
  // OTP request + logout are pre-auth by nature; both are rate-limited.
  // (verify uses verifyPortalOtp, portal/[slug]/* use requirePortalAuth — pattern-detected.)
  "portal/auth/request-otp",
  "portal/auth/logout",
  // Public branding for the portal shell — anonymous by design, PUBLIC_READ rate limit.
  "portal/[slug]/branding",
]);

// Patterns indicating the route IS authenticated. ANY of these is enough.
const AUTH_PATTERNS = [
  /requireBusinessAuth\s*\(/,
  /requireBusinessPermission\s*\(/, // requireBusinessAuth + a tenant capability check
  /requireTenantPermission\s*\(/,
  /requirePlatformPermission\s*\(/,
  /requirePlatformRole\s*\(/,
  /requireAuth\s*\(/,
  /verifyCronAuth\s*\(/,
  /resolveSession\s*\(/,
  /getCurrentUser\s*\(/,
  /validateMcpToken\s*\(/,   // MCP bearer-token auth (SHA-256, businessId derived from token)
  /handleMcpRequest\s*\(/,   // delegates to the MCP handler, which always runs validateMcpToken
  /requirePortalAuth\s*\(/,   // portal session auth (PortalSession cookie, SHA-256 token, slug-scoped)
  /requireOnlineClassesAuth\s*\(/, // _lib wrapper: requireBusinessAuth + online_classes tier gate
  /requireCustomerAccess\s*\(/,   // src/lib/customer-access.ts: requireBusinessAuth + customer read/write rule
  /verifyPortalOtp\s*\(/,     // portal OTP verify — the auth step itself (rate-limited, hashed, atomic consume)
];

const TOKEN_AUTH_PATTERNS = [
  // For webhook-style routes that authenticate via a query/body secret:
  /timingSafeEqual\s*\(/,
  /WEBHOOK_SECRET/,
  /CRON_SECRET/,
  /verify\w*Signature\s*\(/,        // verifyMorningWebhookSignature, verifyStripeSignature, etc.
  /validateMcpToken\s*\(/,          // MCP bearer-token auth (SHA-256, businessId from token)
  /constructEvent\s*\(/,             // stripe.webhooks.constructEvent
  /signatureValid/,                   // common variable name
  /webhookSecret/i,
  /WHATSAPP_WEBHOOK_VERIFY_TOKEN/,  // Meta statuses webhook verify handshake
  /verifyVoiceAgentSecret\s*\(/,    // AllDog voice agent — Bearer secret, timing-safe (src/lib/alldog/voice-agent/auth.ts)
  /verifyVoiceInitSecret\s*\(/,     // AllDog voice agent — ElevenLabs initiation webhook, same secret, timing-safe
];

function listRouteFiles(dir, prefix = "") {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...listRouteFiles(full, prefix ? `${prefix}/${entry}` : entry));
    } else if (entry === "route.ts") {
      out.push({ path: prefix, file: full });
    }
  }
  return out;
}

function checkSessionWithBranch(content) {
  if (!/getSession\s*\(/.test(content)) return false;
  // Must also have a !session branch — either a status response or a redirect
  return /Unauthorized|401|403/.test(content) || /if\s*\(\s*!\s*session/.test(content);
}

function isCronRoute(routePath) {
  return routePath.startsWith("cron/") || routePath === "cron";
}

const routes = listRouteFiles(API_DIR);
const violations = [];

for (const { path: routePath, file } of routes) {
  const isPublic = PUBLIC_ROUTES.has(routePath);
  const isCron = isCronRoute(routePath);
  const content = readFileSync(file, "utf8");

  const hasGuard = AUTH_PATTERNS.some((rx) => rx.test(content)) || checkSessionWithBranch(content);
  const hasTokenAuth = TOKEN_AUTH_PATTERNS.some((rx) => rx.test(content));

  if (isCron) {
    // Cron routes must use verifyCronAuth specifically
    if (!/verifyCronAuth\s*\(/.test(content)) {
      violations.push({
        route: routePath,
        file: relative(ROOT, file),
        reason: "cron route missing verifyCronAuth()",
      });
    }
    continue;
  }

  if (isPublic) {
    // Public webhooks should still use token auth
    if (routePath.startsWith("webhooks/") && !hasTokenAuth) {
      violations.push({
        route: routePath,
        file: relative(ROOT, file),
        reason: "webhook route on PUBLIC list but lacks token verification",
      });
    }
    continue;
  }

  if (!hasGuard) {
    violations.push({
      route: routePath,
      file: relative(ROOT, file),
      reason:
        "no auth helper detected. Use requireBusinessAuth/requireTenantPermission/" +
        "requirePlatformPermission/verifyCronAuth, or add to PUBLIC_ROUTES allowlist.",
    });
  }
}

console.log(`Audited ${routes.length} API routes.`);
if (violations.length === 0) {
  console.log("✓ No auth gaps found.");
  process.exit(0);
}

console.error(`\n✗ ${violations.length} potential auth gap(s):\n`);
for (const v of violations) {
  console.error(`  ${v.route}`);
  console.error(`    ${v.file}`);
  console.error(`    → ${v.reason}\n`);
}
process.exit(1);
