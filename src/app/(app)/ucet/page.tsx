import Link from "next/link";
import { and, desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { legalAcceptances } from "@/db/schema";
import { DeleteAccountForm } from "@/components/auth/DeleteAccountForm";
import { Button } from "@/components/ui/button";
import { planAccountDeletion } from "@/lib/account";
import { getAuthContext } from "@/lib/auth";
import { LEGAL_DOCUMENTS_VERSION } from "@/lib/legal/config";

export const dynamic = "force-dynamic";
export const metadata = { title: "Účet a data — Manymi" };

function formatDateCz(iso: string): string {
  return new Intl.DateTimeFormat("cs-CZ", {
    dateStyle: "long",
    timeStyle: "short",
    timeZone: "Europe/Prague",
  }).format(new Date(iso));
}

export default async function AccountPage() {
  const ctx = await getAuthContext();
  if (!ctx) return null;

  const [acceptance] = await db
    .select()
    .from(legalAcceptances)
    .where(
      and(
        eq(legalAcceptances.userId, ctx.userId),
        eq(legalAcceptances.documentsVersion, LEGAL_DOCUMENTS_VERSION),
      ),
    )
    .orderBy(desc(legalAcceptances.acceptedAt))
    .limit(1);
  const plan = await planAccountDeletion(ctx.userId);
  const isOwner = ctx.role === "owner";

  return (
    <div className="container" style={{ maxWidth: 760, paddingTop: 40, paddingBottom: 40 }}>
      <p className="eyebrow">Nastavení účtu</p>
      <h1 className="display h2" style={{ marginBottom: 32 }}>
        Účet a data
      </h1>

      <section className="legal-doc" style={{ padding: 0, maxWidth: "none" }}>
        <h2>Přihlášený uživatel</h2>
        <p>
          <strong>{ctx.userName}</strong>
          <br />
          {ctx.userEmail}
        </p>
        <p>
          Heslo změníte přes <Link href="/zapomenute-heslo">obnovu hesla</Link>.
        </p>

        <h2>Souhlas s podmínkami</h2>
        <p>
          {acceptance
            ? `Aktuální verzi dokumentů (${LEGAL_DOCUMENTS_VERSION}) jste přijali ${formatDateCz(acceptance.acceptedAt)}.`
            : `Aktuální verze dokumentů: ${LEGAL_DOCUMENTS_VERSION}.`}{" "}
          <Link href="/podminky">Obchodní podmínky</Link> ·{" "}
          <Link href="/zpracovatelska-smlouva">Zpracovatelská smlouva</Link> ·{" "}
          <Link href="/ochrana-osobnich-udaju">Ochrana osobních údajů</Link> ·{" "}
          <Link href="/subdodavatele">Subdodavatelé</Link>
        </p>

        <h2>Export dat firmy {ctx.activeCompany.name}</h2>
        <p>
          Stáhněte si všechna data aktivní firmy (doklady, položky, kontakty, platby, banka,
          pokladna, přílohy, historie e-mailů…) jako ZIP se soubory JSON. Doklady pro účely
          zákonné archivace exportujte také v sekci{" "}
          <Link href="/nastaveni?tab=export">Nastavení → Export</Link> (PDF, ISDOC, Pohoda XML).
        </p>
        {isOwner ? (
          <Button asChild variant="outline">
            <a href="/api/account/export">Stáhnout kompletní export (ZIP)</a>
          </Button>
        ) : (
          <p>Kompletní export může stáhnout jen vlastník firmy.</p>
        )}

        <h2>Zrušení účtu</h2>
        <p>Zrušení účtu je nevratné. Před zrušením si stáhněte export dat.</p>
        {plan.companiesToDelete.length > 0 && (
          <p>
            <strong>Smažou se tyto firmy včetně všech dokladů</strong> (jste jejich jediný
            vlastník): {plan.companiesToDelete.map((c) => c.name).join(", ")}.
          </p>
        )}
        {plan.companiesToLeave.length > 0 && (
          <p>
            Z těchto firem budete odebráni, jejich data zůstanou ostatním členům:{" "}
            {plan.companiesToLeave.map((c) => c.name).join(", ")}.
          </p>
        )}
        <p>
          Data ze záloh zmizí nejpozději do 30 dní. Záznam o souhlasu s podmínkami uchováváme 4
          roky (viz <Link href="/ochrana-osobnich-udaju">Zásady</Link>).
        </p>
        <DeleteAccountForm />
      </section>
    </div>
  );
}
