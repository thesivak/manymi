import { getSessionCookie } from "better-auth/cookies";
import { NextResponse, type NextRequest } from "next/server";
import { AUTH_COOKIE_PREFIX } from "@/lib/auth-constants";
import { resolveHostRoute } from "@/lib/host-routing";
import { MCP_API_PATH, MCP_PATH } from "@/lib/mcp/connect";
import { APP_URL, SITE_URL } from "@/lib/site-urls";

// Rychlá (optimistická) kontrola existence session cookie. Skutečné ověření
// session proti EU databázi dělá `getAuthContext()` v layoutu a API handlerech.
// Jediný seznam veřejných cest (bez přihlášení); host-routing landing page
// (manymi.cz vs. app.manymi.cz) se napojuje na začátku `middleware()`.
const PUBLIC_PATHS = [
  "/sign-in",
  "/sign-up",
  "/zapomenute-heslo",
  "/nove-heslo",
  "/pravni-informace",
  "/podminky",
  "/ochrana-osobnich-udaju",
  "/zpracovatelska-smlouva",
  "/subdodavatele",
  // Landing page (manymi.cz; lokálně a na preview pod /site) a waitlist
  "/site",
  "/waitlist",
  "/robots.txt",
  "/sitemap.xml",
  "/api/waitlist",
  // /.well-known zůstává veřejné, aby dotazy klientů skončily čistou 404, ne přesměrováním
  // na přihlášení (OAuth discovery pro MCP záměrně neexistuje).
  "/.well-known",
  "/api/auth",
  "/api/health",
  // MCP server (API klíč, bez cookies); veřejné /mcp se na /api/mcp přepisuje ještě před touto kontrolou.
  "/api/mcp",
  // Inbound bank bridge authenticates exclusively with a company Bearer API key.
  "/api/bank/inbound",
  // Vercel Cron endpoints authenticate exclusively with Bearer CRON_SECRET (no user session cookie).
  "/api/cron",
  // Stažení PDF přes podepsaný odkaz z MCP: token je ve fragmentu URL, stránka sama nic nečte.
  "/stazeni-pdf",
];

// PDF dokladu s podepsaným tokenem (MCP get_invoice_pdf) funguje bez cookie. Token chodí jen
// v hlavičce Authorization (ne v URL, ta končí v logách); ověřuje ho až route handler,
// middleware jen nepřesměruje na přihlášení. Edge runtime: jen kontrola tvaru, žádné node:crypto.
const SIGNED_PDF_PATH = /^\/api\/invoices\/[^/]+\/pdf$/;
const PDF_TOKEN_HEADER = /^Bearer\s+mpdf1\./i;

function isSignedPdfRequest(request: NextRequest): boolean {
  return (
    SAFE_METHODS.has(request.method) &&
    SIGNED_PDF_PATH.test(request.nextUrl.pathname) &&
    PDF_TOKEN_HEADER.test(request.headers.get("authorization") ?? "")
  );
}

function isPublicPath(pathname: string): boolean {
  // Discovery sondy (i vložené za cestu, např. /mcp/.well-known/…) končí 404, ne přihlášením.
  if (pathname.includes("/.well-known/")) return true;
  return PUBLIC_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
// /api/auth má vlastní kontrolu originu (Better Auth), /api/mcp se ověřuje Bearer klíčem bez cookies
// (/mcp mimo /api/ kontrolou neprochází vůbec).
const CSRF_EXEMPT_PREFIXES = ["/api/auth", "/api/mcp", "/api/bank/inbound"];
const EXTRA_TRUSTED_ORIGINS = ["https://app.manymi.cz", "https://manymi.cz", "https://www.manymi.cz"];

/**
 * Ochrana proti CSRF (audit N09): zápisové požadavky na API autentizované cookie musí
 * přijít ze stejného originu. Moderní prohlížeče posílají `Origin` u všech POST/PATCH/DELETE.
 */
function isCrossSiteWrite(request: NextRequest): boolean {
  const { pathname } = request.nextUrl;
  if (!pathname.startsWith("/api/") || SAFE_METHODS.has(request.method)) return false;
  if (CSRF_EXEMPT_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`))) return false;

  const origin = request.headers.get("origin");
  if (!origin) {
    return request.headers.get("sec-fetch-site") !== "same-origin";
  }
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  const proto = request.headers.get("x-forwarded-proto") ?? request.nextUrl.protocol.replace(":", "");
  if (host && origin === `${proto}://${host}`) return false;
  if (origin === request.nextUrl.origin) return false;
  return !EXTRA_TRUSTED_ORIGINS.includes(origin);
}

/** Plugin admin během impersonace drží původní session superadmina v cookie `….admin_session`. */
function isImpersonationRequest(request: NextRequest): boolean {
  return request.cookies.getAll().some((c) => c.name.endsWith(`${AUTH_COOKIE_PREFIX}.admin_session`));
}

// Impersonace je jen pro čtení: za zákazníka nic neměníme. Povolené je jen ukončení,
// odhlášení a nové přihlášení (to vytvoří vlastní session, za zákazníka nic nedělá).
const IMPERSONATION_WRITE_ALLOWLIST = new Set([
  "/api/admin/impersonate/stop",
  "/api/auth/sign-out",
  "/api/auth/sign-in/email",
  "/api/auth/sign-in/social",
  "/api/auth/sign-up/email",
  "/api/auth/request-password-reset",
  "/api/auth/reset-password",
]);

export default function middleware(request: NextRequest) {
  // Host-routing: manymi.cz → landing page, ostatní cesty → app.manymi.cz
  const route = resolveHostRoute(
    {
      host: request.headers.get("host"),
      pathname: request.nextUrl.pathname,
      search: request.nextUrl.search,
    },
    { siteUrl: SITE_URL, appUrl: APP_URL },
  );
  if (route.kind === "redirect") {
    return NextResponse.redirect(route.url, 308);
  }
  if (route.kind === "rewrite") {
    const url = request.nextUrl.clone();
    url.pathname = route.pathname;
    return NextResponse.rewrite(url);
  }

  if (
    !SAFE_METHODS.has(request.method) &&
    isImpersonationRequest(request) &&
    !IMPERSONATION_WRITE_ALLOWLIST.has(request.nextUrl.pathname)
  ) {
    return NextResponse.json(
      { error: "Probíhá impersonace — v režimu jen pro čtení nelze nic měnit. Ukončete ji v pruhu nahoře." },
      { status: 403 },
    );
  }

  if (isCrossSiteWrite(request)) {
    return NextResponse.json({ error: "Požadavek z cizího webu byl odmítnut." }, { status: 403 });
  }

  const { pathname } = request.nextUrl;
  // Metodu požadavku předáme serveru v hlavičce, kterou klient nemůže podvrhnout (přepíšeme ji),
  // aby getAuthContext mohl odmítnout zápis z impersonované session i bez cookie admin_session.
  const forwarded = new Headers(request.headers);
  forwarded.set("x-manymi-method", request.method);
  const next = () => NextResponse.next({ request: { headers: forwarded } });

  // Veřejná adresa MCP serveru: interní rewrite (ne redirect, ten MCP klienti nesnesou)
  // na route handler /api/mcp. Na přihlášení ji nikdy nepošleme, ověřuje se API klíčem.
  if (pathname === MCP_PATH) {
    const url = request.nextUrl.clone();
    url.pathname = MCP_API_PATH;
    return NextResponse.rewrite(url, { request: { headers: forwarded } });
  }

  if (isPublicPath(pathname) || isSignedPdfRequest(request)) {
    return next();
  }

  const sessionCookie = getSessionCookie(request, { cookiePrefix: AUTH_COOKIE_PREFIX });
  if (sessionCookie) {
    return next();
  }

  if (pathname.startsWith("/api/")) {
    return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  }
  const signIn = new URL("/sign-in", request.url);
  if (pathname !== "/") signIn.searchParams.set("next", pathname);
  return NextResponse.redirect(signIn);
}

export const config = {
  matcher: [
    "/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",
    "/(api|trpc)(.*)",
  ],
};
