import { redirect } from "next/navigation";
import { AuthShell } from "@/components/auth/AuthShell";
import { OAuthBlocked } from "@/components/oauth/OAuthGate";
import { OAuthCompanyForm } from "@/components/oauth/OAuthCompanyForm";
import { hasAccess } from "@/lib/access-db";
import { getAuthContext, getSessionUser, hasAcceptedCurrentLegalDocuments } from "@/lib/auth";

export const dynamic = "force-dynamic";
export const metadata = { title: "Připojení AI asistenta — Manymi" };

// Krok OAuth toku po přihlášení (postLogin): uživatel vybere firmu, ke které asistent dostane přístup.
export default async function OAuthCompanyPage() {
  const user = await getSessionUser();
  if (!user) redirect("/sign-in");

  if (!(await hasAccess(user.email))) {
    return (
      <AuthShell eyebrow="Připojení AI asistenta" title="Vyberte firmu.">
        <OAuthBlocked reason="not_allowed" />
      </AuthShell>
    );
  }
  if (!(await hasAcceptedCurrentLegalDocuments(user.id))) {
    return (
      <AuthShell eyebrow="Připojení AI asistenta" title="Vyberte firmu.">
        <OAuthBlocked reason="legal" />
      </AuthShell>
    );
  }

  const ctx = await getAuthContext();
  if (!ctx) redirect("/sign-in");

  return (
    <AuthShell eyebrow="Připojení AI asistenta" title="Vyberte firmu.">
      <p className="lead" style={{ marginBottom: 24 }}>
        AI asistent bude pracovat jen s firmou, kterou vyberete. K ostatním firmám přístup nedostane.
      </p>
      <OAuthCompanyForm
        companies={ctx.companies.map((c) => ({ id: c.id, name: c.name, ico: c.ico ?? "" }))}
        activeCompanyId={ctx.activeCompany.id}
      />
    </AuthShell>
  );
}
