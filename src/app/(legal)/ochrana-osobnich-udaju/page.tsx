import Link from "next/link";
import { LegalDoc, OperatorBox } from "@/components/legal/LegalDoc";
import { AUTH_COOKIE_PREFIX } from "@/lib/auth-constants";
import { OPERATOR } from "@/lib/legal/config";

export const metadata = {
  title: "Zásady ochrany osobních údajů — Manymi",
  description: "Jak sivak.ai s.r.o. zpracovává osobní údaje uživatelů služby Manymi, včetně cookies.",
};

export default function PrivacyPage() {
  return (
    <LegalDoc title="Zásady ochrany osobních údajů">
      <p>
        Tyto zásady popisují, jak zpracováváme osobní údaje <strong>uživatelů</strong> služby{" "}
        {OPERATOR.serviceName} v souladu s nařízením (EU) 2016/679 (GDPR) a zákonem č. 110/2019 Sb.
      </p>

      <h2>1. Správce</h2>
      <OperatorBox />
      <p>
        S dotazy a žádostmi ohledně osobních údajů se obracejte na{" "}
        <a href={`mailto:${OPERATOR.privacyEmail}`}>{OPERATOR.privacyEmail}</a>.
      </p>

      <h2>2. Kdy jsme správcem a kdy zpracovatelem</h2>
      <p>
        Pro údaje o vás jako uživateli (účet, přihlášení, komunikace s námi) jsme{" "}
        <strong>správcem</strong> a řídí se jimi tyto zásady. Pro osobní údaje, které do Služby
        vkládáte vy (např. vaši odběratelé, dodavatelé a jejich kontaktní osoby v dokladech), jste
        správcem vy a my <strong>zpracovatelem</strong> — to upravuje{" "}
        <Link href="/zpracovatelska-smlouva">Zpracovatelská smlouva</Link>.
      </p>

      <h2>3. Jaké údaje zpracováváme, proč a jak dlouho</h2>
      <div className="legal-table-wrap">
        <table className="legal-table">
          <thead>
            <tr>
              <th>Údaje</th>
              <th>Účel</th>
              <th>Právní základ</th>
              <th>Doba uložení</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Jméno, e-mail, otisk hesla (heslo samotné neukládáme), u přihlášení přes Google také identifikátor účtu Google a profilová fotografie</td>
              <td>Založení a vedení účtu, přihlášení, poskytování Služby</td>
              <td>Plnění smlouvy (čl. 6 odst. 1 písm. b) GDPR)</td>
              <td>Po dobu existence účtu</td>
            </tr>
            <tr>
              <td>Údaje o přihlášení: IP adresa, typ prohlížeče (user agent), čas přihlášení</td>
              <td>Bezpečnost účtu, správa aktivních přihlášení, prevence zneužití (omezení počtu pokusů)</td>
              <td>Oprávněný zájem na zabezpečení Služby (čl. 6 odst. 1 písm. f) GDPR)</td>
              <td>Do vypršení přihlášení (nejdéle 30 dní) nebo odhlášení; počitadla pokusů minuty</td>
            </tr>
            <tr>
              <td>Záznam o souhlasu s podmínkami: verze dokumentů, čas, IP adresa, user agent</td>
              <td>Prokázání uzavření smlouvy a jejího obsahu</td>
              <td>Oprávněný zájem na obhajobě právních nároků</td>
              <td>Po dobu trvání účtu a 4 roky po jeho zrušení</td>
            </tr>
            <tr>
              <td>Údaje o vaší firmě (název, IČO, DIČ, adresa, bankovní účet, kontakty), pokud jste OSVČ</td>
              <td>Vystavování dokladů vaším jménem, poskytování Služby</td>
              <td>Plnění smlouvy</td>
              <td>Po dobu existence firmy ve Službě</td>
            </tr>
            <tr>
              <td>Připojení AI asistenta přes OAuth: identifikátor aplikace asistenta, udělený souhlas (firma, rozsah oprávnění), otisky přístupových a obnovovacích tokenů</td>
              <td>Umožnit vámi vybranému AI asistentovi pracovat s daty vybrané firmy</td>
              <td>Plnění smlouvy (čl. 6 odst. 1 písm. b) GDPR)</td>
              <td>Do odpojení asistenta v Nastavení; přístupový token platí 1 hodinu, obnovovací nejdéle 30 dní</td>
            </tr>
            <tr>
              <td>E-mail, případně jméno a firma zadané na waitlistu (manymi.cz/waitlist)</td>
              <td>Zařazení do uzavřené bety a zaslání pozvánky</td>
              <td>Kroky před uzavřením smlouvy na vaši žádost (čl. 6 odst. 1 písm. b) GDPR)</td>
              <td>Bez pozvánky nejdéle 12 měsíců; po pozvání po dobu, kdy máte do bety přístup. Odhlásit se můžete e-mailem na podporu</td>
            </tr>
            <tr>
              <td>Komunikace s podporou</td>
              <td>Vyřízení dotazu, zlepšování Služby</td>
              <td>Plnění smlouvy / oprávněný zájem</td>
              <td>3 roky od vyřízení</td>
            </tr>
            <tr>
              <td>Technické záznamy serveru (IP adresa, čas, požadovaná adresa)</td>
              <td>Provoz, diagnostika chyb, bezpečnost</td>
              <td>Oprávněný zájem</td>
              <td>Nejdéle 30 dní</td>
            </tr>
            <tr>
              <td>Provozní e-maily (ověření e-mailu, obnova hesla, důležitá oznámení o Službě a změnách podmínek)</td>
              <td>Fungování účtu a plnění informačních povinností</td>
              <td>Plnění smlouvy</td>
              <td>Po dobu existence účtu</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p>
        Marketingová sdělení vám bez vašeho souhlasu neposíláme. Nepoužíváme automatizované
        rozhodování ani profilování.
      </p>

      <h2>4. Kde údaje zpracováváme a kdo k nim má přístup</h2>
      <p>
        Databáze i serverová část aplikace běží v <strong>Evropské unii</strong> (Frankfurt nad
        Mohanem, Německo). Přihlašování provozujeme sami v této databázi. Údaje zpracovávají pro nás
        pouze subdodavatelé uvedení na stránce <Link href="/subdodavatele">Subdodavatelé</Link>{" "}
        (hosting, databáze, odesílání e-mailů). E-maily se odesílají přes globální síť Cloudflare a
        jsou doručovány na servery příjemců. Některé tyto společnosti mají mateřskou společnost v
        USA; případné předání je chráněno standardními smluvními doložkami EU nebo certifikací v
        rámci EU-US Data Privacy Framework.
      </p>
      <p>
        Pokud se přihlásíte přes Google, Google LLC zpracovává údaje o vašem přihlášení jako
        samostatný správce podle svých zásad. Údaje dále můžeme předat orgánům veřejné moci, ukládá-li
        nám to zákon.
      </p>

      <h2>5. Cookies</h2>
      <p>
        Používáme <strong>pouze nezbytné cookies</strong>, bez kterých Služba nemůže fungovat
        (přihlášení a jeho zabezpečení). Nepoužíváme analytické ani reklamní cookies, a proto
        nevyžadujeme souhlas (§ 89 odst. 3 zákona č. 127/2005 Sb.).
      </p>
      <ul>
        <li>
          <code>{AUTH_COOKIE_PREFIX}.session_token</code> — udržuje vás přihlášené; platnost 30 dní
          nebo do odhlášení.
        </li>
        <li>
          Dočasné cookies s prefixem <code>{AUTH_COOKIE_PREFIX}.</code> během přihlášení přes
          Google (ochrana proti podvržení požadavku); platnost několik minut.
        </li>
      </ul>
      <p>Pokud bychom v budoucnu chtěli použít jiné cookies, vyžádáme si předem váš souhlas.</p>

      <h2>6. Zabezpečení</h2>
      <p>
        Komunikace je šifrována (HTTPS), databáze je šifrována i v klidu, hesla ukládáme pouze jako
        kryptografický otisk, API klíče jen jako otisk SHA-256. Přístup k produkčním systémům mají
        jen pověřené osoby. Podrobnosti uvádí příloha{" "}
        <Link href="/zpracovatelska-smlouva">Zpracovatelské smlouvy</Link>.
      </p>

      <h2>7. Vaše práva</h2>
      <p>Máte právo:</p>
      <ul>
        <li>na přístup ke svým údajům a jejich kopii,</li>
        <li>na opravu nepřesných údajů,</li>
        <li>na výmaz („být zapomenut“) — účet můžete sami zrušit v sekci „Účet a data“,</li>
        <li>na omezení zpracování,</li>
        <li>na přenositelnost údajů — export dat najdete v sekci „Účet a data“,</li>
        <li>vznést námitku proti zpracování založenému na oprávněném zájmu,</li>
        <li>
          podat stížnost u Úřadu pro ochranu osobních údajů, Pplk. Sochora 27, 170 00 Praha 7,{" "}
          <a href="https://uoou.gov.cz" target="_blank" rel="noreferrer">
            uoou.gov.cz
          </a>
          .
        </li>
      </ul>
      <p>
        Žádosti vyřizujeme bez zbytečného odkladu, nejpozději do jednoho měsíce. Pište na{" "}
        <a href={`mailto:${OPERATOR.privacyEmail}`}>{OPERATOR.privacyEmail}</a>.
      </p>

      <h2>8. Změny zásad</h2>
      <p>
        Zásady můžeme aktualizovat. O podstatných změnách vás informujeme e-mailem nebo ve Službě.
      </p>
    </LegalDoc>
  );
}
