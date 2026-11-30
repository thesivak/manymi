import Link from "next/link";
import { LegalDoc, OperatorBox } from "@/components/legal/LegalDoc";
import { LEGAL_DOCUMENTS_VERSION } from "@/lib/legal/config";

export const metadata = {
  title: "Právní informace — Manymi",
  description: "Provozovatel služby Manymi, obchodní podmínky, ochrana osobních údajů a zpracovatelská smlouva.",
};

export default function LegalIndexPage() {
  return (
    <LegalDoc title="Právní informace">
      <h2>Provozovatel</h2>
      <OperatorBox />

      <h2>Dokumenty</h2>
      <ul>
        <li>
          <Link href="/podminky">Obchodní podmínky</Link> — pravidla užívání služby Manymi.
        </li>
        <li>
          <Link href="/zpracovatelska-smlouva">Zpracovatelská smlouva (DPA)</Link> — jak
          zpracováváme osobní údaje, které do Manymi vkládáte (vaši odběratelé, dodavatelé, kontakty).
        </li>
        <li>
          <Link href="/ochrana-osobnich-udaju">Zásady ochrany osobních údajů</Link> — jak
          zpracováváme údaje o vás jako uživateli, včetně cookies.
        </li>
        <li>
          <Link href="/subdodavatele">Subdodavatelé a umístění dat</Link> — kdo pro nás data
          zpracovává a kde jsou uložena.
        </li>
      </ul>
      <p>
        Verze sady dokumentů: <code>{LEGAL_DOCUMENTS_VERSION}</code>. Kde jsou data uložena:
        databáze i běh aplikace jsou v Evropské unii (Frankfurt nad Mohanem, Německo).
      </p>
    </LegalDoc>
  );
}
