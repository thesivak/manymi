import { redirect } from "next/navigation";
import { AuthShell } from "@/components/auth/AuthShell";
import { SignUpForm } from "@/components/auth/SignUpForm";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { isRegistrationOpen } from "@/lib/access";
import { getSessionUser } from "@/lib/auth";
import { isAuthConfigured, isGoogleSignInEnabled } from "@/lib/better-auth";
import { LEGAL_DOCUMENTS_VERSION } from "@/lib/legal/config";

export const dynamic = "force-dynamic";

export default async function SignUpPage() {
  if (!isAuthConfigured()) redirect("/sign-in");
  if (await getSessionUser()) redirect("/");

  return (
    <AuthShell eyebrow="Registrace pro podnikatele" title="Založte si účet.">
      {!isRegistrationOpen() && (
        <Alert style={{ marginBottom: 20 }}>
          <AlertDescription>
            Registrace je zatím dostupná jen pro pozvané uživatele (např. účetní pozvané do firmy).
          </AlertDescription>
        </Alert>
      )}
      <SignUpForm legalVersion={LEGAL_DOCUMENTS_VERSION} googleEnabled={isGoogleSignInEnabled()} />
    </AuthShell>
  );
}
