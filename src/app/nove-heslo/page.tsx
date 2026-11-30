import { AuthShell } from "@/components/auth/AuthShell";
import { ResetPasswordForm } from "@/components/auth/PasswordResetForms";

export const dynamic = "force-dynamic";
export const metadata = { title: "Nové heslo — Manymi" };

export default async function ResetPasswordPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string; error?: string }>;
}) {
  const sp = await searchParams;
  return (
    <AuthShell eyebrow="Obnova přístupu" title="Nastavte nové heslo.">
      <ResetPasswordForm token={sp.error ? "" : (sp.token ?? "")} />
    </AuthShell>
  );
}
