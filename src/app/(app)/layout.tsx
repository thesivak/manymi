import type { Viewport } from "next";
import { redirect } from "next/navigation";
import { cookies } from "next/headers";
import { AUTH_COOKIE_PREFIX } from "@/lib/auth-constants";
import { ImpersonationBanner } from "@/components/admin/ImpersonationBanner";
import { getImpersonation } from "@/lib/superadmin";
import { AppShell } from "@/components/AppShell";
import { SignOutButton } from "@/components/auth/SignOutButton";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { getAuthContext, getSessionUser, hasAcceptedCurrentLegalDocuments } from "@/lib/auth";
import { isAuthConfigured } from "@/lib/better-auth";
import { hasAccess, isOperatorAdmin } from "@/lib/access-db";
import { formatLongTodayCz } from "@/lib/domain/money";

export const viewport: Viewport = { viewportFit: "cover" };

export const dynamic = "force-dynamic";

export default async function AuthenticatedLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  if (!isAuthConfigured()) {
    redirect("/sign-in");
  }

  const sessionUser = await getSessionUser();
  if (!sessionUser) {
    redirect("/sign-in");
  }

  // Přístup a souhlas s podmínkami jsou nezávislá čtení: jeden okruh do DB místo dvou.
  const [allowed, acceptedLegal] = await Promise.all([
    hasAccess(sessionUser.email),
    hasAcceptedCurrentLegalDocuments(sessionUser.id),
  ]);

  if (!allowed) {
    const blockedImpersonation = await getImpersonation();
    return (
      <>
      {blockedImpersonation && <ImpersonationBanner email={blockedImpersonation.targetEmail} />}
      <main className="auth-wrap">
        <Alert>
          <AlertTitle>Přístup omezen</AlertTitle>
          <AlertDescription className="mb-4">
            Tato instalace Manymi je momentálně vyhrazena pouze pro povolené účty.
          </AlertDescription>
          <SignOutButton />
        </Alert>
      </main>
      </>
    );
  }

  // Souhlas s aktuální verzí podmínek + DPA je podmínkou užívání (i po jejich změně).
  if (!acceptedLegal) {
    redirect("/souhlas");
  }

  const ctx = await getAuthContext();
  if (!ctx) {
    // Impersonace uživatele bez firmy: žádné přesměrování (sign-in by vrátil zpět na "/"),
    // jen vysvětlení a možnost impersonaci ukončit.
    if (sessionUser.impersonating) {
      return (
        <>
          <ImpersonationBanner email={sessionUser.email} />
          <main className="auth-wrap">
            <Alert>
              <AlertTitle>Uživatel zatím nemá firmu</AlertTitle>
              <AlertDescription>
                Účet {sessionUser.email} ještě nemá žádnou firmu, v aplikaci tedy není co zobrazit.
                Firmu za něj během impersonace (jen pro čtení) založit nelze.
              </AlertDescription>
            </Alert>
          </main>
        </>
      );
    }
    redirect("/sign-in");
  }

  const impersonation = await getImpersonation();
  const staleImpersonationCookie =
    !impersonation &&
    (await cookies()).getAll().some((c) => c.name.endsWith(`${AUTH_COOKIE_PREFIX}.admin_session`));

  return (
    <>
      {impersonation && <ImpersonationBanner email={impersonation.targetEmail} />}
      {staleImpersonationCookie && <ImpersonationBanner email={null} />}
      <AppShell
        activeCompany={ctx.activeCompany}
        companies={ctx.companies}
        todayLabel={formatLongTodayCz()}
        user={{
          name: sessionUser.name,
          email: sessionUser.email,
          image: sessionUser.image,
          isAdmin: !impersonation && isOperatorAdmin(sessionUser.email),
        }}
      >
        {children}
      </AppShell>
    </>
  );
}
