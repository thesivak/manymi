import { toNextJsHandler } from "better-auth/next-js";
import { NextResponse } from "next/server";
import { ensureDatabaseReady } from "@/db";
import { auth } from "@/lib/better-auth";
import { isExpiredImpersonation } from "@/lib/superadmin-config";

const handlers = toNextJsHandler(auth);

// OAuth discovery (RFC 8414 / OIDC) pod /api/auth záměrně nepublikujeme. Plugin oauth-provider
// metadata vrací ze svého `onRequest` ještě před routerem Better Auth (disabledPaths je nezastaví),
// proto je zablokujeme tady: MCP klienti (Codex, mcp-remote) by jinak našli autorizační server
// a spustili OAuth s callbackem na localhost. Přihlášení do aplikace /.well-known nepoužívá.
function isDiscoveryPath(req: Request): boolean {
  return new URL(req.url).pathname.includes("/.well-known/");
}

const notFound = () => NextResponse.json({ error: "Not found" }, { status: 404 });

// Během impersonace smí přes Better Auth projít jen odhlášení a nové přihlášení (vlastní
// session); vše ostatní je jen pro čtení. Vynuceno podle session v DB, ne podle cookie.
const IMPERSONATION_ALLOWED_POSTS = new Set([
  "/api/auth/sign-out",
  "/api/auth/sign-in/email",
  "/api/auth/sign-in/social",
  "/api/auth/sign-up/email",
  "/api/auth/request-password-reset",
  "/api/auth/reset-password",
]);

// Během impersonace smí GET jen číst session a veřejné klíče/metadata (žádné ověřovací odkazy apod.).
const IMPERSONATION_ALLOWED_GETS = new Set(["/api/auth/get-session", "/api/auth/ok", "/api/auth/jwks"]);

type ImpersonatedSession = { impersonatedBy?: string | null; createdAt?: Date; token?: string };

type GuardResult = { blocked: Response } | { impersonated: boolean };

/** Jediné načtení session pro celý požadavek; při chybě ověření požadavek nepustíme dál. */
async function impersonationGuard(req: Request): Promise<GuardResult> {
  let current;
  try {
    await ensureDatabaseReady();
    current = await auth.api.getSession({ headers: req.headers, query: { disableRefresh: true } });
  } catch {
    return { blocked: NextResponse.json({ error: "Ověření přihlášení se nezdařilo. Zkuste to znovu." }, { status: 503 }) };
  }
  const session = current?.session as ImpersonatedSession | undefined;
  if (!session?.impersonatedBy) return { impersonated: false };

  const path = new URL(req.url).pathname;
  // Tvrdý limit 30 minut od vzniku: vypršelou impersonační session rovnou zrušíme.
  if (isExpiredImpersonation(session)) {
    await auth.api.signOut({ headers: req.headers }).catch(() => undefined);
    // Nové přihlášení, odhlášení, registrace, reset hesla (i odkaz z e-mailu) a návrat z Google musí projít.
    const passThrough =
      (req.method !== "GET" && IMPERSONATION_ALLOWED_POSTS.has(path)) ||
      (req.method === "GET" && (path.startsWith("/api/auth/callback/") || path.startsWith("/api/auth/reset-password/")));
    if (passThrough) return { impersonated: false };
    return { blocked: NextResponse.json({ error: "Impersonace vypršela." }, { status: 401 }) };
  }
  const allowed = req.method === "GET" ? IMPERSONATION_ALLOWED_GETS.has(path) : IMPERSONATION_ALLOWED_POSTS.has(path);
  if (!allowed) {
    return { blocked: NextResponse.json({ error: "Během impersonace nelze nic měnit." }, { status: 403 }) };
  }
  return { impersonated: true };
}

/** Impersonovaná session se nesmí prodlužovat (Better Auth jinak obnovuje expiraci). */
function withoutRefresh(req: Request): Request {
  const url = new URL(req.url);
  url.searchParams.set("disableRefresh", "true");
  return new Request(url, req);
}

export async function GET(req: Request) {
  if (isDiscoveryPath(req)) return notFound();
  const guard = await impersonationGuard(req);
  if ("blocked" in guard) return guard.blocked;
  return handlers.GET(guard.impersonated ? withoutRefresh(req) : req);
}

export async function POST(req: Request) {
  if (isDiscoveryPath(req)) return notFound();
  const guard = await impersonationGuard(req);
  if ("blocked" in guard) return guard.blocked;
  return handlers.POST(req);
}
