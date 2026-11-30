import { toNextJsHandler } from "better-auth/next-js";
import { NextResponse } from "next/server";
import { ensureDatabaseReady } from "@/db";
import { auth } from "@/lib/better-auth";
import { isExpiredImpersonation } from "@/lib/superadmin-config";

const handlers = toNextJsHandler(auth);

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

type ImpersonatedSession = { impersonatedBy?: string | null; createdAt?: Date; token?: string };

async function impersonationGuard(req: Request): Promise<Response | null> {
  const current = await auth.api.getSession({ headers: req.headers, query: { disableRefresh: true } }).catch(() => null);
  const session = current?.session as ImpersonatedSession | undefined;
  if (!session?.impersonatedBy) return null;

  // Tvrdý limit 30 minut od vzniku: vypršelou impersonační session rovnou zrušíme.
  if (isExpiredImpersonation(session)) {
    await auth.api.signOut({ headers: req.headers }).catch(() => undefined);
    return NextResponse.json({ error: "Impersonace vypršela." }, { status: 401 });
  }
  const path = new URL(req.url).pathname;
  if (req.method !== "GET" && !IMPERSONATION_ALLOWED_POSTS.has(path)) {
    return NextResponse.json({ error: "Během impersonace nelze nic měnit." }, { status: 403 });
  }
  return null;
}

/** Impersonovaná session se nesmí prodlužovat (Better Auth jinak obnovuje expiraci). */
function withoutRefresh(req: Request): Request {
  const url = new URL(req.url);
  url.searchParams.set("disableRefresh", "true");
  return new Request(url, req);
}

export async function GET(req: Request) {
  await ensureDatabaseReady();
  const blocked = await impersonationGuard(req);
  if (blocked) return blocked;
  const current = await auth.api.getSession({ headers: req.headers, query: { disableRefresh: true } }).catch(() => null);
  const impersonated = Boolean((current?.session as ImpersonatedSession | undefined)?.impersonatedBy);
  return handlers.GET(impersonated ? withoutRefresh(req) : req);
}

export async function POST(req: Request) {
  await ensureDatabaseReady();
  const blocked = await impersonationGuard(req);
  if (blocked) return blocked;
  return handlers.POST(req);
}
