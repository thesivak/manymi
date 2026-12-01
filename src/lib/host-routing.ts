// Decides how a request on the marketing domain (manymi.cz / www.manymi.cz) is served.
// Every other host (app.manymi.cz, localhost, Vercel previews) is served as the app,
// where the landing page stays reachable at /site for local development and previews.

export const LANDING_INTERNAL_PATH = "/site";

/** Public legal pages; they live on both hosts because the landing footer links to them. */
const LEGAL_PATHS = /^\/(podminky|ochrana-osobnich-udaju|zpracovatelska-smlouva|subdodavatele|pravni-informace)\/?$/;

/** Paths served as-is on the marketing domain. */
const SITE_PASSTHROUGH = [
  /^\/waitlist(\/|$)/,
  LEGAL_PATHS,
  /^\/api(\/|$)/,
  // MCP server (middleware ho přepisuje na /api/mcp); klienti nesnesou přesměrování.
  /^\/mcp$/,
  // Discovery sondy i vložené za cestu (/mcp/.well-known/…): 404 na místě, ne přesměrování.
  /\/\.well-known\//,
  /^\/(robots\.txt|sitemap\.xml)$/,
];

export type HostRoute =
  | { kind: "next" }
  | { kind: "rewrite"; pathname: string }
  | { kind: "redirect"; url: string };

function hostnameOf(url: string): string {
  return new URL(url).hostname.toLowerCase();
}

export function isSiteHost(host: string | null | undefined, siteUrl: string): boolean {
  if (!host) return false;
  const hostname = host.toLowerCase().split(":")[0];
  const site = hostnameOf(siteUrl);
  return hostname === site || hostname === `www.${site}`;
}

export function resolveHostRoute(
  input: { host: string | null | undefined; pathname: string; search: string },
  urls: { siteUrl: string; appUrl: string },
): HostRoute {
  if (!isSiteHost(input.host, urls.siteUrl)) {
    return { kind: "next" };
  }

  const { pathname, search } = input;

  if (pathname === "/") {
    return { kind: "rewrite", pathname: LANDING_INTERNAL_PATH };
  }
  if (pathname === LANDING_INTERNAL_PATH || pathname.startsWith(`${LANDING_INTERNAL_PATH}/`)) {
    return { kind: "redirect", url: `${urls.siteUrl}/` };
  }
  // API stays reachable on the old domain so existing MCP clients keep working
  // (a cross-origin redirect would drop their Authorization header).
  if (SITE_PASSTHROUGH.some((pattern) => pattern.test(pathname))) {
    return { kind: "next" };
  }
  // Everything else is the app: old bookmarks like manymi.cz/faktury move to app.manymi.cz.
  return { kind: "redirect", url: `${urls.appUrl}${pathname}${search}` };
}
