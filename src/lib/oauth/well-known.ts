import { oauthProviderAuthServerMetadata, oauthProviderOpenIdConfigMetadata } from "@better-auth/oauth-provider";
import { auth } from "@/lib/better-auth";

// Discovery pro MCP klienty. Better Auth běží pod /api/auth, klienti ale metadata hledají
// v kořeni domény (RFC 8414 / RFC 9728 / OIDC Discovery, včetně vložené cesty).
export const authServerMetadata = oauthProviderAuthServerMetadata(auth);
export const openIdConfiguration = oauthProviderOpenIdConfigMetadata(auth);

/**
 * RFC 9728 Protected Resource Metadata. Plugin mcp ho obslouží v `onRequest` podle cesty
 * v kořeni domény (`/.well-known/oauth-protected-resource[/api/mcp]`), proto mu předáme
 * původní požadavek beze změny.
 */
export async function protectedResourceMetadata(request: Request): Promise<Response> {
  const res = await auth.handler(request);
  const headers = new Headers(res.headers);
  headers.set("Access-Control-Allow-Origin", "*");
  return new Response(res.body, { status: res.status, headers });
}
