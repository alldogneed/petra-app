jest.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@/lib/mcp-allowlist", () => ({ isMcpAllowedBusiness: async () => true }));
import { capScopesForRole, connectionBaseScopes, managerMayHoldScope, MCP_PROFILES, ADMIN_SCOPE } from "@/lib/mcp-auth";

const full = MCP_PROFILES.full;

describe("manager MCP scopes follow the owner's permission matrix (גבעת הכלבים 2/12/2026)", () => {
  it("default manager: payments yes, analytics + destructive no", () => {
    const s = capScopesForRole(full, "manager", false, null);
    expect(s).toContain("write:payments");
    expect(s).not.toContain("read:analytics");
    expect(s).not.toContain(ADMIN_SCOPE);
  });

  it("owner grants revenue + deletes → analytics + destructive", () => {
    const s = capScopesForRole(full, "manager", false, { "tenant.finance.summary": true, "tenant.critical.delete": true });
    expect(s).toContain("read:analytics");
    expect(s).toContain(ADMIN_SCOPE);
  });

  it("owner takes payments away → no write:payments", () => {
    expect(capScopesForRole(full, "manager", false, { "tenant.payments.write": false })).not.toContain("write:payments");
  });

  it("destructive needs an explicit grant, never the role default", () => {
    expect(managerMayHoldScope(ADMIN_SCOPE, null)).toBe(false);
    expect(managerMayHoldScope(ADMIN_SCOPE, { "tenant.critical.delete": false })).toBe(false);
  });

  it("owner unchanged, staff read-only", () => {
    expect(capScopesForRole(full, "owner")).toEqual(full);
    expect(capScopesForRole(full, "staff").every((x) => x.startsWith("read:"))).toBe(true);
  });

  it("base scopes come from the profile when known", () => {
    expect(connectionBaseScopes(["read:clients"], "full")).toEqual(full);
    expect(connectionBaseScopes(["read:clients"], "read")).toEqual(MCP_PROFILES.read);
    expect(connectionBaseScopes(["read:clients"], null)).toEqual(["read:clients"]);
    expect(connectionBaseScopes(["read:clients"], "bogus")).toEqual(["read:clients"]);
  });
});
