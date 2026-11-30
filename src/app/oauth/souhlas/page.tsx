import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { AuthShell } from "@/components/auth/AuthShell";
import { OAuthBlocked } from "@/components/oauth/OAuthGate";
import { OAuthConsentForm } from "@/components/oauth/OAuthConsentForm";
import { hasAccess } from "@/lib/access-db";
import { getAuthContext, getSessionUser, hasAcceptedCurrentLegalDocuments } from "@/lib/auth";
import { auth } from "@/lib/better-auth";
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

  const clientId = sp.client_id ?? "";
  const client = clientId
    ? await auth.api
        .getOAuthClientPublic({ query: { client_id: clientId }, headers: await headers() })
        .catch(() => null)
    : null;
  // Název klienta si aplikace při registraci určuje sama, proto ho zobrazujeme jen jako text.
  const clientName = (client as { client_name?: string } | null)?.client_name?.trim() || "Neznámá aplikace";
  const clientUri = (client as { client_uri?: string } | null)?.client_uri;
  const scopes = (sp.scope ?? "").split(" ").filter(Boolean);

  return (
    <AuthShell eyebrow="Připojení AI asistenta" title="Povolit přístup?">
      <OAuthConsentForm
        clientName={clientName}
        clientHost={clientUri ? safeHost(clientUri) : null}
        companyName={ctx.activeCompany.name}
        scopes={scopes.map((s) => ({ id: s, label: SCOPE_LABELS[s] ?? s }))}
      />
    </AuthShell>
  );
}

function safeHost(uri: string): string | null {
  try {
    return new URL(uri).host;
  } catch {
    return null;
  }
}
