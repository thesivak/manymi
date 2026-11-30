import { redirect } from "next/navigation";
import { ImpersonationBanner } from "@/components/admin/ImpersonationBanner";
import { isImpersonating } from "@/lib/superadmin";
import { AuthShell } from "@/components/auth/AuthShell";
import { LegalAcceptForm } from "@/components/auth/LegalAcceptForm";
import { getSessionUser, hasAcceptedCurrentLegalDocuments } from "@/lib/auth";
import { LEGAL_DOCUMENTS_EFFECTIVE_LABEL, LEGAL_DOCUMENTS_VERSION } from "@/lib/legal/config";

export const dynamic = "force-dynamic";
export const metadata = { title: "Souhlas s podmínkami — Manymi" };

export default async function ConsentPage() {
  const user = await getSessionUser();
  if (!user) redirect("/sign-in");
  if (await hasAcceptedCurrentLegalDocuments(user.id)) redirect("/");

  return (
    <AuthShell eyebrow="Než budete pokračovat" title="Podmínky užívání.">
      <p className="auth-hint" style={{ marginBottom: 20 }}>
        Manymi provozuje sivak.ai s.r.o. Pro používání služby potřebujeme váš souhlas s aktuálním
        zněním dokumentů (účinné od {LEGAL_DOCUMENTS_EFFECTIVE_LABEL}). Účet: {user.email}
      </p>
      {(await isImpersonating()) ? (
        <>
          <ImpersonationBanner email={user.email} />
          <p className="lead" style={{ marginTop: 16 }}>
            Uživatel zatím neodsouhlasil aktuální podmínky. Během impersonace je za něj potvrdit nelze.
          </p>
        </>
      ) : (
        <LegalAcceptForm version={LEGAL_DOCUMENTS_VERSION} />
      )}
    </AuthShell>
  );
}
