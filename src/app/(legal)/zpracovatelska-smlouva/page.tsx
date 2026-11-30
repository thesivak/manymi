import Link from "next/link";
import { LegalDoc, OperatorBox } from "@/components/legal/LegalDoc";
import { OPERATOR } from "@/lib/legal/config";

export const metadata = {
  title: "Zpracovatelská smlouva (DPA) — Manymi",
  description: "Smlouva o zpracování osobních údajů podle čl. 28 GDPR pro službu Manymi.",
};

export default function DpaPage() {
  return (
    <LegalDoc title="Smlouva o zpracování osobních údajů">
      <p>
        Tato smlouva o zpracování osobních údajů (dále jen „DPA“) podle čl. 28 nařízení (EU)
        2016/679 (dále jen „GDPR“) je součástí{" "}
        <Link href="/podminky">Obchodních podmínek</Link> služby {OPERATOR.serviceName}.
      </p>

      <h2>1. Smluvní strany</h2>
      <p>
        1.1 <strong>Správcem</strong> je Uživatel, resp. Firma, jejíž data Uživatel ve Službě vede
        (dále jen „Správce“).
      </p>
      <p>
        1.2 <strong>Zpracovatelem</strong> je:
      </p>
      <OperatorBox />
      <p>
        1.3 DPA je uzavřena vyjádřením souhlasu při registraci nebo při prvním přihlášení a platí po
        dobu trvání smlouvy o užívání Služby a dále do výmazu dat podle čl. 9. V otázkách ochrany
        osobních údajů má DPA přednost před Obchodními podmínkami.
      </p>

      <h2>2. Předmět, povaha a účel zpracování</h2>
      <p>
        2.1 Zpracovatel zpracovává osobní údaje obsažené v Datech Uživatele výhradně za účelem
        poskytování Služby: ukládání, uspořádání, vyhledávání, zobrazování, generování dokladů (PDF,
        ISDOC, exporty), odesílání e-mailů na pokyn Správce, zálohování, export a výmaz.
      </p>
      <p>
        2.2 <strong>Kategorie subjektů údajů:</strong> odběratelé a dodavatelé Správce a jejich
        kontaktní osoby, příjemci e-mailů odesílaných ze Služby, uživatelé pozvaní Správcem, případně
        další osoby uvedené Správcem v dokladech, poznámkách a přílohách.
      </p>
      <p>
        2.3 <strong>Kategorie osobních údajů:</strong> identifikační údaje (jméno, obchodní firma,
        IČO, DIČ, adresa), kontaktní údaje (e-mail, telefon), platební údaje (číslo účtu, IBAN,
        variabilní symbol, údaje o platbách a importovaných bankovních pohybech), obsah dokladů,
        příloh a e-mailů.
      </p>
      <p>
        2.4 Zpracování zvláštních kategorií osobních údajů (čl. 9 GDPR) ani údajů o rozsudcích v
        trestních věcech se nepředpokládá. Správce je do Služby nevkládá, není-li to nezbytné a
        zákonné.
      </p>

      <h2>3. Pokyny správce</h2>
      <p>
        3.1 Zpracovatel zpracovává osobní údaje pouze na základě doložených pokynů Správce.
        Pokynem je i užití funkcí Služby Správcem nebo jeho uživateli (např. odeslání dokladu
        e-mailem, import, export, smazání) a nastavení API klíčů.
      </p>
      <p>
        3.2 Zpracovatel neprodleně upozorní Správce, pokud má za to, že pokyn porušuje GDPR nebo
        jiný předpis o ochraně osobních údajů. Zpracovatel může osobní údaje zpracovat i bez pokynu,
        ukládá-li mu to právo EU nebo členského státu; v takovém případě Správce předem informuje,
        nezakazuje-li to zákon.
      </p>

      <h2>4. Povinnosti zpracovatele</h2>
      <p>Zpracovatel:</p>
      <ol>
        <li>
          zajistí, aby se osoby oprávněné zpracovávat osobní údaje zavázaly k mlčenlivosti nebo aby
          se na ně vztahovala zákonná povinnost mlčenlivosti;
        </li>
        <li>přijme technická a organizační opatření podle čl. 32 GDPR uvedená v Příloze 1;</li>
        <li>dodržuje podmínky pro zapojení dalších zpracovatelů podle čl. 6;</li>
        <li>
          je Správci nápomocen při plnění povinnosti reagovat na žádosti subjektů údajů, zejména
          poskytnutím funkcí pro export, opravu a výmaz údajů ve Službě;
        </li>
        <li>
          je Správci nápomocen při plnění povinností podle čl. 32 až 36 GDPR s ohledem na povahu
          zpracování a informace, které má k dispozici;
        </li>
        <li>
          po skončení poskytování Služby osobní údaje vymaže podle čl. 9, nevyžaduje-li právo EU
          nebo členského státu jejich uložení;
        </li>
        <li>
          poskytne Správci informace potřebné k doložení splnění povinností podle čl. 28 GDPR a
          umožní audity podle čl. 8.
        </li>
      </ol>

      <h2>5. Porušení zabezpečení</h2>
      <p>
        5.1 Zpracovatel oznámí Správci porušení zabezpečení osobních údajů bez zbytečného odkladu,
        nejpozději do 48 hodin poté, co se o něm dozvěděl, e-mailem na adresu Vlastníka Firmy.
      </p>
      <p>
        5.2 Oznámení obsahuje, je-li to v danou chvíli možné, popis povahy porušení, kategorie a
        přibližný počet dotčených subjektů a záznamů, pravděpodobné důsledky, přijatá a navrhovaná
        opatření a kontakt pro další informace. Informace, které nejsou k dispozici, poskytne
        Zpracovatel postupně.
      </p>

      <h2>6. Další zpracovatelé</h2>
      <p>
        6.1 Správce uděluje Zpracovateli obecné povolení zapojit další zpracovatele. Aktuální seznam
        je uveden na stránce <Link href="/subdodavatele">Subdodavatelé</Link>.
      </p>
      <p>
        6.2 O zamýšlené změně (doplnění nebo nahrazení dalšího zpracovatele) Zpracovatel informuje
        Správce e-mailem nejméně 30 dní předem. Správce může proti změně vznést odůvodněnou námitku;
        nedohodnou-li se strany na řešení, může Správce smlouvu vypovědět před účinností změny.
      </p>
      <p>
        6.3 Zpracovatel uloží dalším zpracovatelům stejné povinnosti ochrany osobních údajů, jaké
        stanoví tato DPA, a odpovídá Správci za plnění jejich povinností.
      </p>

      <h2>7. Místo zpracování a předávání do třetích zemí</h2>
      <p>
        7.1 Osobní údaje jsou ukládány a zpracovávány v Evropské unii (Frankfurt nad Mohanem,
        Německo).
      </p>
      <p>
        7.2 K předání osobních údajů do třetí země může dojít jen v rozsahu uvedeném v seznamu
        subdodavatelů (zejména při doručování e-mailů přes globální síť a při případném přístupu
        technické podpory poskytovatelů) a pouze při splnění podmínek kapitoly V GDPR, zejména na
        základě rozhodnutí o odpovídající ochraně (EU-US Data Privacy Framework) nebo standardních
        smluvních doložek.
      </p>
      <p>
        7.3 Za předání údajů do nástrojů, které Správce sám připojí přes API nebo MCP, odpovídá
        Správce; takové nástroje nejsou dalšími zpracovateli Zpracovatele.
      </p>

      <h2>8. Audity</h2>
      <p>
        8.1 Zpracovatel na žádost Správce poskytne dokumentaci a odpovědi na přiměřené dotazy
        týkající se ochrany osobních údajů.
      </p>
      <p>
        8.2 Pokud to nestačí k doložení souladu, může Správce nebo jím pověřený auditor vázaný
        mlčenlivostí provést audit, nejvýše jednou za 12 měsíců (vyjma auditu po porušení
        zabezpečení nebo na žádost dozorového úřadu), s oznámením nejméně 30 dní předem, v pracovní
        době a na náklady Správce. Audit nesmí ohrozit bezpečnost ani data jiných uživatelů.
      </p>

      <h2>9. Výmaz a vrácení údajů</h2>
      <p>
        9.1 Před ukončením smlouvy může Správce data exportovat (export dokladů a kompletní export
        dat Firmy). Tím je splněna povinnost údaje vrátit.
      </p>
      <p>
        9.2 Při zrušení účtu nebo smazání Firmy Správcem jsou data v produkční databázi vymazána bez
        zbytečného odkladu; ze záloh jsou odstraněna nejpozději po uplynutí jejich retenční doby,
        nejdéle do 30 dní. Při ukončení smlouvy Zpracovatelem postupuje Zpracovatel podle čl. 13.4
        Obchodních podmínek.
      </p>

      <h2>10. Povinnosti správce</h2>
      <p>
        Správce odpovídá za to, že má pro zpracování osobních údajů ve Službě právní základ, že
        subjekty údajů řádně informoval, že pokyny dávané Zpracovateli jsou v souladu s právními
        předpisy a že chrání přístupové údaje svých uživatelů a API klíče.
      </p>

      <h2>11. Odpovědnost a závěrečná ustanovení</h2>
      <p>
        11.1 Odpovědnost stran se řídí čl. 82 GDPR a Obchodními podmínkami; omezení odpovědnosti
        podle Obchodních podmínek se nepoužije tam, kde to právní předpisy nepřipouštějí.
      </p>
      <p>11.2 DPA se řídí právem České republiky.</p>

      <h2>Příloha 1 — Technická a organizační opatření</h2>
      <ul>
        <li>
          <strong>Umístění:</strong> databáze a běh aplikace v EU (Frankfurt nad Mohanem); vybraní
          poskytovatelé infrastruktury s vlastními certifikacemi bezpečnosti (např. ISO 27001, SOC 2).
        </li>
        <li>
          <strong>Šifrování:</strong> přenos výhradně přes HTTPS (TLS) s HSTS; šifrování databáze a
          záloh v klidu u poskytovatele databáze.
        </li>
        <li>
          <strong>Přihlašování a účty:</strong> ověření e-mailu, hesla uložena jen jako
          kryptografický otisk (scrypt), minimální délka hesla, omezení počtu pokusů o přihlášení,
          expirace přihlášení, zneplatnění přihlášení při změně hesla, volitelné přihlášení přes
          Google.
        </li>
        <li>
          <strong>Oddělení dat:</strong> logické oddělení dat jednotlivých firem na úrovni aplikace;
          role vlastník/účetní; citlivé operace (nastavení, API klíče, pozvánky, smazání firmy) jen
          pro vlastníka.
        </li>
        <li>
          <strong>API:</strong> API klíče vázané na firmu, ukládané jen jako otisk SHA-256, s
          možností okamžitého zneplatnění.
        </li>
        <li>
          <strong>Ochrana aplikace:</strong> bezpečnostní hlavičky HTTP, ochrana proti
          požadavkům z cizích webů (kontrola původu požadavku), validace vstupů.
        </li>
        <li>
          <strong>Přístup Zpracovatele:</strong> přístup k produkčním systémům jen pověřené osoby,
          s vícefaktorovým ověřením u poskytovatelů infrastruktury, podle principu nejnižších
          oprávnění.
        </li>
        <li>
          <strong>Dostupnost:</strong> pravidelné zálohy databáze u poskytovatele databáze;
          postup obnovy.
        </li>
        <li>
          <strong>Vývoj a provoz:</strong> změny procházejí revizí a automatickými testy;
          aktualizace závislostí; minimalizace osobních údajů v technických záznamech.
        </li>
        <li>
          <strong>Incidenty:</strong> postup pro řešení incidentů včetně oznamování podle čl. 5.
        </li>
      </ul>

      <h2>Příloha 2 — Další zpracovatelé</h2>
      <p>
        Aktuální seznam: <Link href="/subdodavatele">Subdodavatelé a umístění dat</Link>.
      </p>
    </LegalDoc>
  );
}
