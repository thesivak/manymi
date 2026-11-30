import { headers } from "next/headers";
import { isImpersonating } from "@/lib/superadmin";
import { redirect } from "next/navigation";
import { AuthShell } from "@/components/auth/AuthShell";
import { OAuthBlocked } from "@/components/oauth/OAuthGate";
import { OAuthConsentForm } from "@/components/oauth/OAuthConsentForm";
import { hasAccess } from "@/lib/access-db";
import { getAuthContext, getSessionUser, hasAcceptedCurrentLegalDocuments } from "@/lib/auth";
import { auth } from "@/lib/better-auth";
import { getOAuthCompanySelection } from "@/lib/oauth/company-selection";
import { SCOPE_LABELS } from "@/lib/oauth-mcp";

export const dynamic = "force-dynamic";
export const metadata = { title: "Povolit přístup AI asistentovi — Manymi" };

export default async function OAuthConsentPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const sp = await searchParams;
  const user = await getSessionUser();
  if (!user) redirect("/sign-in");

  if (await isImpersonating()) {
    return (
      <AuthShell eyebrow="Připojení AI asistenta" title="Nelze během impersonace.">
        <p className="lead">AI asistenta může připojit jen sám uživatel. Ukončete impersonaci.</p>
      </AuthShell>
    );
  }

  if (!(await hasAccess(user.email))) {
    return (
      <AuthShell eyebrow="Připojení AI asistenta" title="Povolit přístup?">
        <OAuthBlocked reason="not_allowed" />
      </AuthShell>
    );
  }
  if (!(await hasAcceptedCurrentLegalDocuments(user.id))) {
    return (
      <AuthShell eyebrow="Připojení AI asistenta" title="Povolit přístup?">
        <OAuthBlocked reason="legal" />
      </AuthShell>
    );
  }

  const ctx = await getAuthContext();
  if (!ctx) redirect("/sign-in");

  // Firma z výběru v tomto OAuth toku (stejná hodnota půjde do tokenu), ne aktuálně aktivní firma.
  const session = await auth.api.getSession({ headers: await headers() });
  const selectedCompanyId = session ? await getOAuthCompanySelection(session.session.id, user.id) : undefined;
  const selectedCompany = ctx.companies.find((c) => c.id === selectedCompanyId);
  if (!selectedCompany) {
    return (
      <AuthShell eyebrow="Připojení AI asistenta" title="Povolit přístup?">
        <p className="lead">
          Výběr firmy vypršel. Spusťte prosím připojení v asistentovi znovu.
        </p>
      </AuthShell>
    );
  }

  const clientId = sp.client_id ?? "";
  const client = clientId
    ? await auth.api
        .getOAuthClientPublic({ query: { client_id: clientId }, headers: await headers() })
        .catch(() => null)
    : null;
  // Název klienta si aplikace při registraci určuje sama, proto ho zobrazujeme jen jako text.
  const clientName = (client as { client_name?: string } | null)?.client_name?.trim() || "Neznámá aplikace";
  // Ověřená identita jen u CIMD (client_id je URL dokumentu na doméně aplikace).
  // client_uri z dynamické registrace si aplikace uvádí sama — jako identitu ho nezobrazujeme.
  const verifiedHost = client && clientId.startsWith("https://") ? safeHost(clientId) : null;
  const scopes = (sp.scope ?? "").split(" ").filter(Boolean);
  // Skutečný cíl přesměrování je podstatnější než název, který si aplikace zvolila sama.
  const redirectTarget = sp.redirect_uri ? redirectLabel(sp.redirect_uri) : null;

  return (
    <AuthShell eyebrow="Připojení AI asistenta" title="Povolit přístup?">
      <OAuthConsentForm
        clientName={clientName}
        clientHost={verifiedHost}
        redirectTarget={redirectTarget}
        companyName={selectedCompany.name}
        companyId={selectedCompany.id}
        scopes={scopes.map((s) => ({ id: s, label: SCOPE_LABELS[s] ?? s }))}
      />
    </AuthShell>
  );
}

function redirectLabel(uri: string): string | null {
  try {
    const url = new URL(uri);
    // Celý cíl včetně dotazu (zkrácený jen kvůli délce), aby nic nezůstalo skryté.
    const raw = `${url.protocol}//${url.host}${url.pathname}${url.search}${url.hash}`;
    const full = raw.length > 300 ? `${raw.slice(0, 300)}…` : raw;
    if (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]") {
      return `aplikace na tomto počítači (${full})`;
    }
    return full;
  } catch {
    return null;
  }
}

function safeHost(uri: string): string | null {
  try {
    return new URL(uri).host;
  } catch {
    return null;
  }
}
