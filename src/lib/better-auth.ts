import crypto from "node:crypto";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError } from "better-auth/api";
import { nextCookies } from "better-auth/next-js";
import { admin, jwt } from "better-auth/plugins";
import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import { mcp } from "@better-auth/mcp";
import { db, ensureDatabaseReady } from "@/db";
import { authSchema, legalAcceptances } from "@/db/schema";
import { hasAccess } from "./access-db";
import { AUTH_COOKIE_PREFIX } from "./auth-constants";
import { LEGAL_DOCUMENTS_VERSION, OPERATOR } from "./legal/config";
import { sendTransactionalEmail } from "./mailer";
import { getOAuthCompanySelection } from "./oauth/company-selection";
import { APP_URL } from "./site-urls";
import {
  MCP_COMPANY_CLAIM,
  MCP_RESOURCE,
  MCP_SCOPE_READ,
  MCP_SCOPE_WRITE,
  OAUTH_COMPANY_PAGE,
  OAUTH_CONSENT_PAGE,
  OAUTH_SCOPES,
} from "./oauth-mcp";

/**
 * Přihlašování běží celé v naší aplikaci (Vercel fra1) a ukládá se do EU databáze
 * (Supabase Frankfurt). Žádná identita uživatele se neposílá externí službě
 * pro správu účtů; telemetrie Better Auth je vypnutá.
 */


function readHeader(headers: Headers | undefined, name: string): string | null {
  return headers?.get(name) ?? null;
}

function clientIp(headers: Headers | undefined): string | null {
  const forwarded = readHeader(headers, "x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0]?.trim() || null;
  return readHeader(headers, "x-real-ip");
}

export async function recordLegalAcceptance(params: {
  userId: string;
  email: string;
  method: "signup" | "prompt";
  headers?: Headers;
}): Promise<void> {
  await ensureDatabaseReady();
  await db.insert(legalAcceptances).values({
    id: crypto.randomUUID(),
    userId: params.userId,
    email: params.email.toLowerCase(),
    documentsVersion: LEGAL_DOCUMENTS_VERSION,
    method: params.method,
    ipAddress: clientIp(params.headers),
    userAgent: readHeader(params.headers, "user-agent")?.slice(0, 500) ?? null,
    acceptedAt: new Date().toISOString(),
  });
}

function authEmail(params: { heading: string; body: string; url: string; cta: string }) {
  const text = `${params.heading}\n\n${params.body}\n\n${params.url}\n\nPokud jste o nic nežádali, tento e-mail ignorujte.\n\n${OPERATOR.serviceName} · ${OPERATOR.name}`;
  const html = `<!doctype html><html lang="cs"><body style="font-family:Inter,Arial,sans-serif;color:#0B1220;max-width:520px;margin:0 auto;padding:32px 16px">
<h1 style="font-size:20px;margin:0 0 16px">${params.heading}</h1>
<p style="font-size:15px;line-height:1.5;margin:0 0 24px">${params.body}</p>
<p style="margin:0 0 24px"><a href="${params.url}" style="display:inline-block;background:#0B1220;color:#fff;text-decoration:none;padding:10px 16px;border-radius:3px;font-size:14px">${params.cta}</a></p>
<p style="font-size:13px;color:#4B5563;line-height:1.5;margin:0">Pokud jste o nic nežádali, tento e-mail ignorujte.<br>${OPERATOR.serviceName} · ${OPERATOR.name}</p>
</body></html>`;
  return { text, html };
}

/**
 * Lokální vývoj bez Cloudflare: odkaz se vypíše do konzole serveru (nikdy v produkci).
 * V produkci se nedoručení zaloguje bez adresy a bez odkazu s tokenem.
 */
function logUndeliveredInDev(delivered: boolean, url: string, kind = "auth") {
  if (delivered) return;
  if (process.env.NODE_ENV !== "production") {
    console.info(`[auth] E-mail nebyl odeslán (chybí poskytovatel). Odkaz: ${url}`);
  } else {
    console.error(`[auth] E-mail (${kind}) se nepodařilo doručit.`);
  }
}

function googleProvider() {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) return {};
  return { google: { clientId, clientSecret, prompt: "select_account" as const } };
}

export function isGoogleSignInEnabled(): boolean {
  return Boolean(process.env.GOOGLE_CLIENT_ID?.trim() && process.env.GOOGLE_CLIENT_SECRET?.trim());
}

export function isAuthConfigured(): boolean {
  return (process.env.BETTER_AUTH_SECRET?.trim().length ?? 0) >= 32;
}

/**
 * Aplikace běží na https://app.manymi.cz (BETTER_AUTH_URL), landing page na https://manymi.cz.
 * Odkazy v ověřovacích a resetovacích e-mailech se skládají z BETTER_AUTH_URL.
 */
const TRUSTED_ORIGINS = [
  "https://app.manymi.cz",
  "https://manymi.cz",
  "https://www.manymi.cz",
  ...(process.env.BETTER_AUTH_TRUSTED_ORIGINS ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean),
];

/** Životnost session: 30 dní, prodloužení nejvýš jednou denně (impersonace se neprodlužuje). */
export const SESSION_LIFETIME = {
  expiresIn: 60 * 60 * 24 * 30,
  updateAge: 60 * 60 * 24,
};

export const auth = betterAuth({
  appName: OPERATOR.serviceName,
  // Bez BETTER_AUTH_URL (testy, CI) použijeme adresu aplikace; OAuth issuer ji potřebuje vždy.
  baseURL: process.env.BETTER_AUTH_URL?.trim() || APP_URL,
  secret: process.env.BETTER_AUTH_SECRET,
  trustedOrigins: TRUSTED_ORIGINS,
  database: drizzleAdapter(db, { provider: "pg", schema: authSchema }),
  telemetry: { enabled: false },
  // JWT plugin podepisuje jen přístupové tokeny OAuth; vlastní /token endpoint pro session JWT vypínáme.
  disabledPaths: [
    "/token",
    // Plugin admin voláme jen serverově (auth.api) z našich auditovaných endpointů;
    // jeho HTTP cesty jsou vypnuté všechny, aby audit nešlo obejít.
    "/admin/create-user",
    "/admin/set-user-password",
    "/admin/remove-user",
    "/admin/update-user",
    "/admin/set-role",
    "/admin/impersonate-user",
    "/admin/stop-impersonating",
    "/admin/list-users",
    "/admin/list-user-sessions",
    "/admin/ban-user",
    "/admin/unban-user",
    "/admin/revoke-user-session",
    "/admin/revoke-user-sessions",
    "/admin/get-user",
    "/admin/has-permission",
    // Výdej tokenů poskytovatelů (Google) aplikace nepotřebuje; během impersonace by šly zneužít.
    "/get-access-token",
    "/refresh-token",
    "/account-info",
    // Správa OAuth souhlasů jen přes Nastavení → MCP & API (revokuje i tokeny).
    "/oauth2/update-consent",
    "/oauth2/delete-consent",
  ],
  advanced: {
    cookiePrefix: AUTH_COOKIE_PREFIX,
    // Vercel dává skutečnou IP klienta do x-vercel-forwarded-for / x-real-ip; bez toho by
    // vícehopový x-forwarded-for spadl do sdíleného bucketu rate limitu.
    ipAddress: { ipAddressHeaders: ["x-vercel-forwarded-for", "x-real-ip", "x-forwarded-for"] },
    database: { generateId: () => crypto.randomUUID() },
  },
  session: SESSION_LIFETIME,
  rateLimit: {
    enabled: true,
    storage: "database",
    window: 60,
    max: 100,
    customRules: {
      "/sign-in/email": { window: 60, max: 5 },
      "/sign-up/email": { window: 60, max: 3 },
      "/request-password-reset": { window: 60, max: 3 },
      "/send-verification-email": { window: 60, max: 3 },
      "/oauth2/register": { window: 60, max: 10 },
    },
  },
  emailAndPassword: {
    enabled: true,
    requireEmailVerification: true,
    minPasswordLength: 10,
    revokeSessionsOnPasswordReset: true,
    sendResetPassword: async ({ user, url }) => {
      const { text, html } = authEmail({
        heading: "Obnova hesla",
        body: "Pro nastavení nového hesla k účtu Manymi klikněte na odkaz níže. Odkaz platí 1 hodinu.",
        url,
        cta: "Nastavit nové heslo",
      });
      const result = await sendTransactionalEmail({
        to: user.email,
        subject: "Manymi — obnova hesla",
        text,
        html,
        fromName: OPERATOR.serviceName,
      });
      logUndeliveredInDev(result.delivered, url, "reset-hesla");
    },
  },
  emailVerification: {
    sendOnSignUp: true,
    sendOnSignIn: true,
    autoSignInAfterVerification: true,
    sendVerificationEmail: async ({ user, url }) => {
      const { text, html } = authEmail({
        heading: "Potvrďte svůj e-mail",
        body: "Děkujeme za registraci v Manymi. Pro dokončení potvrďte svou e-mailovou adresu.",
        url,
        cta: "Potvrdit e-mail",
      });
      const result = await sendTransactionalEmail({
        to: user.email,
        subject: "Manymi — potvrzení e-mailu",
        text,
        html,
        fromName: OPERATOR.serviceName,
      });
      logUndeliveredInDev(result.delivered, url, "overeni-emailu");
    },
  },
  socialProviders: googleProvider(),
  account: {
    accountLinking: { enabled: true, trustedProviders: ["google"] },
  },
  databaseHooks: {
    user: {
      create: {
        before: async (user, ctx) => {
          if (!(await hasAccess(user.email))) {
            throw new APIError("BAD_REQUEST", {
              message: "Registrace je zatím dostupná jen pro pozvané uživatele.",
            });
          }
          if (ctx?.path === "/sign-up/email") {
            const body = (ctx.body ?? {}) as Record<string, unknown>;
            if (body.acceptedLegalVersion !== LEGAL_DOCUMENTS_VERSION) {
              throw new APIError("BAD_REQUEST", {
                message: "Pro registraci je nutné souhlasit s obchodními podmínkami a zpracovatelskou smlouvou.",
              });
            }
          }
        },
        after: async (user, ctx) => {
          if (ctx?.path !== "/sign-up/email") return;
          await recordLegalAcceptance({
            userId: user.id,
            email: user.email,
            method: "signup",
            headers: ctx.request?.headers ?? ctx.headers,
          });
        },
      },
    },
  },
  plugins: [
    // Superadmin: role „admin“ má jen e-mail ze SUPERADMIN_EMAILS (synchronizuje bootstrap DB).
    admin({
      adminRoles: ["admin"],
      defaultRole: "user",
      impersonationSessionDuration: 30 * 60,
      allowImpersonatingAdmins: false,
      bannedUserMessage: "Účet je zablokovaný. Kontaktujte podporu na podpora@manymi.cz.",
    }),
    jwt({ disableSettingJwtHeader: true }),
    // OAuth 2.1 server (dříve připojení AI asistentů k MCP). MCP ho od přechodu na API klíče
    // nepoužívá a discovery pod /api/auth/.well-known blokuje route handler; viz src/lib/oauth-mcp.ts.
    mcp({
      resource: MCP_RESOURCE,
      loginPage: "/sign-in",
      consentPage: OAUTH_CONSENT_PAGE,
      scopes: [...OAUTH_SCOPES],
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      clientRegistrationDefaultApplicationType: "infer",
      clientRegistrationDefaultScopes: ["openid", "offline_access", MCP_SCOPE_READ, MCP_SCOPE_WRITE],
      clientRegistrationAllowedScopes: [...OAUTH_SCOPES],
      postLogin: {
        page: OAUTH_COMPANY_PAGE,
        // Uživatel vždy výslovně vybere firmu, ke které asistent dostane přístup.
        shouldRedirect: async ({ user, session, isContinuation }) => {
          if (!isContinuation) return true;
          return !(await getOAuthCompanySelection(session.id, user.id));
        },
        // Firma z výběru v tomto OAuth toku (vázaného na session), ne „aktivní firma“ aplikace.
        consentReferenceId: async ({ user, session }) => {
          const companyId = await getOAuthCompanySelection(session.id, user.id);
          if (!companyId) {
            throw new APIError("BAD_REQUEST", { message: "Vyberte firmu, ke které chcete asistentovi povolit přístup." });
          }
          return companyId;
        },
      },
      customAccessTokenClaims: ({ referenceId }) => (referenceId ? { [MCP_COMPANY_CLAIM]: referenceId } : {}),
    }),
    cimd({ fetchClientMetadataResource, metadataProfile: "mcp-2026-07-28" }),
    nextCookies(),
  ],
});

export type AuthSession = typeof auth.$Infer.Session;
