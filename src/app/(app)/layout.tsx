import { redirect } from "next/navigation";
import { AppShell } from "@/components/AppShell";
import { SignOutButton } from "@/components/auth/SignOutButton";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { getAuthContext, getSessionUser, hasAcceptedCurrentLegalDocuments } from "@/lib/auth";
import { isAuthConfigured } from "@/lib/better-auth";
import { isEmailAllowed } from "@/lib/access";
import { formatLongTodayCz } from "@/lib/domain/money";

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

  if (!isEmailAllowed(sessionUser.email)) {
    return (
      <main className="auth-wrap">
        <Alert>
          <AlertTitle>Přístup omezen</AlertTitle>
          <AlertDescription className="mb-4">
            Tato instalace Manymi je momentálně vyhrazena pouze pro povolené účty.
          </AlertDescription>
          <SignOutButton />
        </Alert>
      </main>
    );
  }

  // Souhlas s aktuální verzí podmínek + DPA je podmínkou užívání (i po jejich změně).
  if (!(await hasAcceptedCurrentLegalDocuments(sessionUser.id))) {
    redirect("/souhlas");
  }

  const ctx = await getAuthContext();
  if (!ctx) {
    redirect("/sign-in");
  }

  return (
    <AppShell
      activeCompany={ctx.activeCompany}
      companies={ctx.companies}
      todayLabel={formatLongTodayCz()}
      user={{ name: sessionUser.name, email: sessionUser.email, image: sessionUser.image }}
    >
      {children}
    </AppShell>
  );
}
