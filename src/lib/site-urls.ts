// Public URLs of the two faces of Manymi, both served by this one Next.js app:
// - SITE_URL (manymi.cz): marketing landing page, pricing and the waitlist
// - APP_URL (app.manymi.cz): the invoicing app itself
// Override per environment with NEXT_PUBLIC_SITE_URL / NEXT_PUBLIC_APP_URL
// (e.g. NEXT_PUBLIC_APP_URL="http://localhost:3000" for local development).

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

export const SITE_URL = trimTrailingSlash(
  process.env.NEXT_PUBLIC_SITE_URL?.trim() || "https://manymi.cz",
);

export const APP_URL = trimTrailingSlash(
  process.env.NEXT_PUBLIC_APP_URL?.trim() || "https://app.manymi.cz",
);

/** Path of the waitlist page; it exists on every host, the canonical one is SITE_URL. */
export const WAITLIST_PATH = "/waitlist";
