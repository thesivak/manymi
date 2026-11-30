import { AuthShell } from "@/components/auth/AuthShell";
import { ForgotPasswordForm } from "@/components/auth/PasswordResetForms";

export const metadata = { title: "Zapomenuté heslo — Manymi" };

export default function ForgotPasswordPage() {
  return (
    <AuthShell eyebrow="Obnova přístupu" title="Zapomenuté heslo.">
      <ForgotPasswordForm />
    </AuthShell>
  );
}
