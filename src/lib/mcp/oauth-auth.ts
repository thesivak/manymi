import { and, eq } from "drizzle-orm";
import { db, ensureDatabaseReady } from "@/db";
import { authUsers, companies, companyMemberships, oauthConsents, type Company } from "@/db/schema";
import { hasAccess } from "@/lib/access-db";
import { hasAcceptedCurrentLegalDocuments } from "@/lib/auth";
import { MCP_COMPANY_CLAIM, MCP_SCOPE_WRITE, MCP_TOOLS_WRITE_SAFE } from "@/lib/oauth-mcp";

/** Ověřené claims přístupového tokenu (JWT payload). */
type JWTPayload = Record<string, unknown> & { sub?: string; scope?: unknown; iat?: number };

export interface McpOAuthContext {
  company: Company;
  userId: string;
  clientId: string;
  allowedTools: ReadonlySet<string>;
}

/**
 * Ověří, že OAuth token (podpis, issuer, audience a expiraci už zkontroloval requireMcpAuth)
 * stále odpovídá platnému stavu: uživatel smí do aplikace, je členem firmy z tokenu
 * a souhlas pro tohoto klienta a firmu nebyl odvolán (odpojení v Nastavení platí okamžitě).
 */
export async function resolveMcpOAuthContext(
  claims: JWTPayload,
  allToolNames: readonly string[],
): Promise<McpOAuthContext | null> {
  const userId = typeof claims.sub === "string" ? claims.sub : null;
  const companyId = typeof claims[MCP_COMPANY_CLAIM] === "string" ? (claims[MCP_COMPANY_CLAIM] as string) : null;
  const clientId =
    typeof claims.azp === "string" ? claims.azp : typeof claims.client_id === "string" ? (claims.client_id as string) : null;
  if (!userId || !companyId || !clientId) return null;

  await ensureDatabaseReady();
  const [user] = await db
    .select({ email: authUsers.email, banned: authUsers.banned, banExpires: authUsers.banExpires })
    .from(authUsers)
    .where(eq(authUsers.id, userId));
  if (!user || !(await hasAccess(user.email))) return null;
  // Zablokovaný účet ztrácí i přístup asistentů.
  if (user.banned && (!user.banExpires || user.banExpires.getTime() > Date.now())) return null;
  if (!(await hasAcceptedCurrentLegalDocuments(userId))) return null;

  const [row] = await db
    .select({ company: companies })
    .from(companyMemberships)
    .innerJoin(companies, eq(companyMemberships.companyId, companies.id))
    .where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.userId, userId)));
  if (!row) return null;

  const [consent] = await db
    .select({ id: oauthConsents.id, scopes: oauthConsents.scopes, createdAt: oauthConsents.createdAt })
    .from(oauthConsents)
    .where(
      and(
        eq(oauthConsents.clientId, clientId),
        eq(oauthConsents.userId, userId),
        eq(oauthConsents.referenceId, companyId),
      ),
    );
  if (!consent) return null;
  // Token vydaný před odpojením a novým připojením (nový souhlas) už neplatí.
  // iat i createdAt jsou na sekundy; token starší než aktuální souhlas neplatí.
  const issuedAtSec = typeof claims.iat === "number" ? claims.iat : 0;
  if (issuedAtSec < Math.floor(consent.createdAt.getTime() / 1000)) return null;

  const tokenScopes = new Set(typeof claims.scope === "string" ? claims.scope.split(" ") : []);
  const canWrite = tokenScopes.has(MCP_SCOPE_WRITE) && consent.scopes.includes(MCP_SCOPE_WRITE);
  const allowedTools = new Set(allToolNames.filter((name) => canWrite || MCP_TOOLS_WRITE_SAFE(name)));

  return { company: row.company, userId, clientId, allowedTools };
}
