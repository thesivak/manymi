import Link from "next/link";
import { SignIn } from "@clerk/nextjs";
import { BrandMark, BrandWord } from "@/components/Brand";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { isClerkConfigured } from "@/lib/clerk-config";

export const dynamic = "force-dynamic";

export default function SignInPage() {
  const configured = isClerkConfigured();

  return (
    <main className="auth-wrap">
      <div style={{ marginBottom: 32 }}>
        <Link href="/" className="brand" style={{ marginBottom: 24 }} aria-label="Manymi">
          <BrandMark />
          <BrandWord />
        </Link>
        <p className="eyebrow" style={{ marginTop: 20 }}>
          Přihlášení do fakturace
        </p>
        <h1 className="display h2">Vítejte zpět.</h1>
      </div>

      {configured ? (
        <SignIn
          routing="path"
          path="/sign-in"
          fallbackRedirectUrl="/"
          appearance={{
            elements: {
              footerAction: { display: "none" },
              footer: { display: "none" },
            },
          }}
        />
      ) : (
        <Alert>
          <AlertTitle>Chybí konfigurace Clerk v .env.local</AlertTitle>
          <AlertDescription>
            Nastavte <code>NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY</code> a{" "}
            <code>CLERK_SECRET_KEY</code> podle souboru <code>.env.example</code>{" "}
            a restartujte server.
          </AlertDescription>
        </Alert>
      )}
    </main>
  );
}

