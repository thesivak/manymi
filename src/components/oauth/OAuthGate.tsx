import Link from "next/link";
import { SignOutButton } from "@/components/auth/SignOutButton";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";

/** Stav, kdy uživatel zatím nemůže připojit AI asistenta (nepovolený účet / chybí souhlas s podmínkami). */
export function OAuthBlocked({ reason }: { reason: "not_allowed" | "legal" }) {
  if (reason === "legal") {
    return (
      <Alert>
        <AlertTitle>Nejdřív odsouhlaste podmínky</AlertTitle>
        <AlertDescription>
          Než připojíte AI asistenta, otevřete <Link href="/souhlas">Manymi</Link> a odsouhlaste
          aktuální obchodní podmínky. Pak připojení v asistentovi spusťte znovu.
        </AlertDescription>
      </Alert>
    );
  }
  return (
    <Alert>
      <AlertTitle>Přístup omezen</AlertTitle>
      <AlertDescription className="mb-4">
        Manymi je v uzavřené betě a váš účet do ní zatím nemá přístup.
      </AlertDescription>
      <SignOutButton />
    </Alert>
  );
}
