/**
 * MCP authentication helpers — token generation, validation, audit logging.
 * Server-side only. Never import from client components.
 */
import crypto from "crypto";
import prisma from "@/lib/prisma";
import { isMcpAllowedBusiness } from "@/lib/mcp-allowlist";
import { parsePermissionOverrides, hasTenantPermission, TENANT_PERMS, type PermissionOverrides } from "@/lib/permissions";

const TOKEN_PREFIX = "petra_mcp_";
const TOKEN_BYTES = 32;

/** Canonical scope set granted to new MCP connections. */
export const DEFAULT_MCP_SCOPES = [
  "read:clients",
  "read:appointments",
  "read:stats",
  "read:services",
  "read:leads",
  "read:orders",
  "read:pets",
  "read:boarding",
  "read:training",
  "read:tasks",
  "read:analytics",
  "read:payments",
  "write:appointments",
  "write:notes",
  "write:reminders",
  "write:clients",
  "write:leads",
  "write:orders",
  "write:tasks",
  "write:boarding",
  "write:pets",
  "write:services",
  "write:payments",
  "write:training",
  "admin:destructive",
];

/**
 * Irreversible operations (hard deletes, forced cancellation of paid orders, deleting
 * calendar blocks). Owner-only — managers get "pending approval" in the UI, so their
 * MCP tokens simply don't carry this scope.
 */
export const ADMIN_SCOPE = "admin:destructive";

/** Read-only subset — granted for profile "read" (or legacy readOnly=true). */
export const READ_ONLY_MCP_SCOPES = DEFAULT_MCP_SCOPES.filter((s) => s.startsWith("read:"));

/** Access profiles offered in the connections UI. "full" = everything the minter's role allows. */
export const MCP_PROFILES: Record<string, string[]> = {
  read: READ_ONLY_MCP_SCOPES,
  intake: ["read:clients", "read:leads", "read:tasks", "read:services", "read:pets", "write:clients", "write:leads", "write:tasks", "write:notes"],
  calendar: ["read:clients", "read:appointments", "read:services", "read:training", "read:boarding", "read:tasks", "write:appointments", "write:reminders"],
  boarding: ["read:clients", "read:pets", "read:boarding", "read:appointments", "write:boarding", "write:notes"],
  full: DEFAULT_MCP_SCOPES,
};
export const MCP_PROFILE_LABELS: Record<string, string> = {
  read: "קריאה בלבד",
  intake: "קבלה — לידים, משימות, לקוחות",
  calendar: "יומן — תורים וזמינות",
  boarding: "פנסיון",
  full: "מלא",
};

/** Scopes a manager-minted token can never carry (mirrors TENANT_PERMS: no FINANCE_SUMMARY, no CRITICAL_DELETE). */
export const MANAGER_DENIED_SCOPES = ["read:analytics", "write:payments", ADMIN_SCOPE];

/**
 * A manager may hold a MANAGER_DENIED_SCOPES entry only when the owner's permission matrix lets
 * them do the same thing in Petra (גבעת הכלבים 2/12/2026 — a manager with payment rights could
 * record payments on screen but not through Claude):
 * - write:payments ⇔ PAYMENTS_WRITE (manager default, like POST/PATCH /api/payments)
 * - read:analytics ⇔ FINANCE_SUMMARY (off for managers unless the owner grants it — revenue totals)
 * - admin:destructive ⇔ an EXPLICIT owner grant of CRITICAL_DELETE (never by role default)
 */
export function managerMayHoldScope(scope: string, overrides: PermissionOverrides | null | undefined): boolean {
  if (scope === "write:payments") return hasTenantPermission("manager", TENANT_PERMS.PAYMENTS_WRITE, overrides);
  if (scope === "read:analytics") return hasTenantPermission("manager", TENANT_PERMS.FINANCE_SUMMARY, overrides);
  if (scope === ADMIN_SCOPE) return overrides?.[TENANT_PERMS.CRITICAL_DELETE] === true;
  return false;
}

/**
 * Cap a scope list by the minter's tenant role. owner / platform admin → unchanged;
 * manager → minus MANAGER_DENIED_SCOPES unless `managerMayHoldScope` (owner's overrides);
 * anything else (staff/volunteer/unknown) → read-only.
 * Applied at mint time AND at every token validation (so a demoted user's token shrinks and a
 * revoked grant takes effect on the next request).
 */
export function capScopesForRole(
  scopes: string[],
  role: string | null | undefined,
  isPlatformAdmin = false,
  overrides: PermissionOverrides | null = null,
): string[] {
  if (isPlatformAdmin || role === "owner") return scopes;
  if (role === "manager") return scopes.filter((s) => !MANAGER_DENIED_SCOPES.includes(s) || managerMayHoldScope(s, overrides));
  return scopes.filter((s) => s.startsWith("read:"));
}

/** Scopes a connection may carry: its profile's set when it has one (so a grant the owner adds later applies without reconnecting), else what was stored. */
export function connectionBaseScopes(stored: string[], profile: string | null | undefined): string[] {
  return profile && Object.prototype.hasOwnProperty.call(MCP_PROFILES, profile) && Array.isArray(MCP_PROFILES[profile])
    ? MCP_PROFILES[profile]
    : stored;
}

/** Default token lifetime for new connections. */
export const MCP_TOKEN_TTL_DAYS = 180;

/** Generate a new MCP bearer token. Returns the raw token (shown once) and its hash. */
export function generateMcpToken(): { raw: string; hash: string } {
  const raw = TOKEN_PREFIX + crypto.randomBytes(TOKEN_BYTES).toString("hex");
  const hash = hashToken(raw);
  return { raw, hash };
}

export function hashToken(raw: string): string {
  return crypto.createHash("sha256").update(raw).digest("hex");
}

export interface McpAuthResult {
  connectionId: string;
  businessId: string;
  scopes: string[];
  /** PlatformUser who minted the token (null for legacy connections). */
  createdByUserId: string | null;
  /** Current tenant role of the minter (null when unknown/legacy → treated as owner-level). */
  minterRole: string | null;
  /** The minter's CURRENT per-member overrides (settings → צוות והרשאות), re-read every request. */
  minterOverrides: PermissionOverrides | null;
}

/**
 * Validate a bearer token from an MCP request.
 * Returns the auth result, or null if invalid/revoked.
 */
export async function validateMcpToken(raw: string, opts: { touch?: boolean } = {}): Promise<McpAuthResult | null> {
  if (!raw || !raw.startsWith(TOKEN_PREFIX)) return null;

  const hash = hashToken(raw);
  const conn = await prisma.mcpConnection.findFirst({
    where: { tokenHash: hash, revokedAt: null },
    select: { id: true, businessId: true, scopes: true, profile: true, createdByUserId: true, expiresAt: true, accessExpiresAt: true },
  });

  if (!conn) return null;

  // Expiry (new tokens default to MCP_TOKEN_TTL_DAYS; legacy rows have null = no expiry).
  if (conn.expiresAt && conn.expiresAt.getTime() < Date.now()) return null;

  // OAuth access tokens are short-lived (1h, src/lib/mcp-oauth.ts) — the client refreshes
  // on 401. Manual tokens have accessExpiresAt = null.
  if (conn.accessExpiresAt && conn.accessExpiresAt.getTime() < Date.now()) return null;

  // Private beta gate: tokens of non-allowlisted businesses are inert.
  if (!(await isMcpAllowedBusiness(conn.businessId))) return null;

  // Governance: a token is tied to the person who minted it. If that member was
  // removed/deactivated from the business the token dies; if their role changed
  // the scopes are re-capped to the CURRENT role on every request.
  let minterRole: string | null = null;
  let minterOverrides: PermissionOverrides | null = null;
  if (conn.createdByUserId) {
    const membership = await prisma.businessUser.findFirst({
      where: { businessId: conn.businessId, userId: conn.createdByUserId, isActive: true },
      select: { role: true, permissionOverrides: true, user: { select: { isActive: true, platformRole: true } } },
    });
    if (membership) {
      if (!membership.user.isActive) return null;
      const isPlatformAdmin = membership.user.platformRole === "super_admin" || membership.user.platformRole === "admin";
      // A platform admin is owner-level everywhere (mirrors requireBusinessAuth impersonation).
      minterRole = isPlatformAdmin ? "owner" : membership.role;
      minterOverrides = isPlatformAdmin ? null : parsePermissionOverrides(membership.permissionOverrides);
      conn.scopes = capScopesForRole(connectionBaseScopes(conn.scopes, conn.profile), minterRole, isPlatformAdmin, minterOverrides);
    } else {
      // No membership row: only an active platform admin (impersonation minting) may keep the token.
      const admin = await prisma.platformUser.findUnique({
        where: { id: conn.createdByUserId },
        select: { isActive: true, platformRole: true },
      });
      const isPlatformAdmin = !!admin && admin.isActive && (admin.platformRole === "super_admin" || admin.platformRole === "admin");
      if (!isPlatformAdmin) return null;
      minterRole = "owner";
    }
  } else {
    // Legacy token (minted before governance): owner-level by assumption, but it can never
    // carry the newest owner-only scope — re-mint to get admin:destructive.
    conn.scopes = conn.scopes.filter((s) => s !== ADMIN_SCOPE);
  }

  // lastUsedAt feeds the stale-token review in the connections UI. Callers that
  // rate-limit should pass touch:false and call touchMcpConnection() after the
  // limiter, so an over-limit token doesn't cost a write per request.
  if (opts.touch !== false) await touchMcpConnection(conn.id);

  return {
    connectionId: conn.id,
    businessId: conn.businessId,
    scopes: conn.scopes,
    createdByUserId: conn.createdByUserId ?? null,
    minterRole,
    minterOverrides,
  };
}

/**
 * True when `raw` hashes to an EXISTING McpConnection row (any state: revoked, expired,
 * access-expired, business not allowlisted…). Used only on the /api/mcp failure path so a
 * legitimately-issued-but-now-rejected token (e.g. an OAuth access token past its 1h expiry,
 * which the client refreshes on 401) never counts against the per-IP brute-force limiter —
 * a guess cannot hit a known hash, so only unknown hashes indicate brute force.
 * One indexed lookup on tokenHash, id only.
 */
export async function isKnownMcpTokenHash(raw: string): Promise<boolean> {
  if (!raw || !raw.startsWith(TOKEN_PREFIX)) return false;
  const row = await prisma.mcpConnection.findFirst({
    where: { tokenHash: hashToken(raw) },
    select: { id: true },
  });
  return !!row;
}

/** Record that a connection was used (awaited — Vercel kills stray promises). */
export async function touchMcpConnection(connectionId: string): Promise<void> {
  await prisma.mcpConnection.update({
    where: { id: connectionId },
    data: { lastUsedAt: new Date() },
  }).catch(() => {});
}

/**
 * PII keys redacted from audit-log params. The log keeps the key (so the call
 * shape is auditable) but masks the value — full names/phones/notes of
 * customers must not accumulate in McpAuditLog.
 */
const PII_PARAM_KEYS = new Set(["name", "phone", "email", "address", "notes", "note", "reason", "search", "item_name", "requested_service", "city", "tags", "title", "description", "text", "summary", "treatment", "breed", "color", "food_brand", "source", "goals", "pet_name", "pet_notes", "checkin_notes", "checkout_notes", "medical_notes", "food_notes", "behavior_notes", "allergies", "medical_conditions", "microchip", "homework", "practice_items", "next_session_goals", "trainer_name", "invoice_number"]);

function redactParams(params: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    if (PII_PARAM_KEYS.has(key)) {
      // Redact fully (no leading-char preview) — arrays too (goals/tags/practice_items).
      if (Array.isArray(value)) out[key] = value.length ? `[${value.length} items ***]` : [];
      else if (value !== null && value !== "") out[key] = "***";
      else out[key] = value;
    } else if (typeof value === "string" && value.length > 200) {
      out[key] = value.slice(0, 200) + "…";
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** Write an audit log entry. Swallows errors so tool failures don't cascade. */
export async function auditLog(
  connectionId: string,
  toolName: string,
  params: Record<string, unknown>,
  status: "success" | "error" | "denied" | "rate_limited",
  resultSummary?: string,
  errorMessage?: string
): Promise<void> {
  try {
    await prisma.mcpAuditLog.create({
      data: {
        connectionId,
        toolName,
        params: redactParams(params) as any,
        status,
        resultSummary: resultSummary ?? null,
        errorMessage: errorMessage ?? null,
      },
    });
  } catch {
    // Never throw from audit logging
  }
}

/** Extract bearer token from Authorization header. */
export function extractBearerToken(authHeader: string | null): string | null {
  if (!authHeader) return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match?.[1] ?? null;
}
