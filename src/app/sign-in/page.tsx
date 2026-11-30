import { redirect } from "next/navigation";
import { AuthShell, safeNextPath } from "@/components/auth/AuthShell";
import { SignInForm } from "@/components/auth/SignInForm";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { isRegistrationOpen } from "@/lib/access";
import { getSessionUser } from "@/lib/auth";
import { isAuthConfigured, isGoogleSignInEnabled } from "@/lib/better-auth";

export const dynamic = "force-dynamic";

const ERROR_NOTICES: Record<string, string> = {
  access_denied: "Přihlášení přes Google bylo zrušeno.",
  unable_to_create_user: "Registrace je zatím dostupná jen pro pozvané uživatele.",
};

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string; error?: string }>;
}) {
  const sp = await searchParams;
  const next = safeNextPath(sp.next);

  if (!isAuthConfigured()) {
    return (
      <AuthShell eyebrow="Přihlášení do fakturace" title="Vítejte zpět.">
        <Alert>
          <AlertTitle>Chybí konfigurace přihlašování</AlertTitle>
          <AlertDescription>
            Nastavte <code>BETTER_AUTH_SECRET</code> (min. 32 znaků) a <code>BETTER_AUTH_URL</code>{" "}
            podle souboru <code>.env.example</code> a restartujte server.
          </AlertDescription>
        </Alert>
      </AuthShell>
    );
  }

  if (await getSessionUser()) redirect(next);

  const notice = sp.error
    ? (ERROR_NOTICES[sp.error] ?? "Přihlášení se nepovedlo. Zkuste to prosím znovu.")
    : undefined;

  return (
    <AuthShell eyebrow="Přihlášení do fakturace" title="Vítejte zpět.">
      <SignInForm
        next={next}
        googleEnabled={isGoogleSignInEnabled()}
        registrationOpen={isRegistrationOpen()}
        notice={notice}
      />
    </AuthShell>
  );
}
