import Link from "next/link";
import { LegalDoc, OperatorBox } from "@/components/legal/LegalDoc";
import { OPERATOR } from "@/lib/legal/config";

export const metadata = {
  title: "Obchodní podmínky — Manymi",
  description: "Obchodní podmínky služby Manymi provozované společností sivak.ai s.r.o.",
};

export default function TermsPage() {
  return (
    <LegalDoc title="Obchodní podmínky">
      <h2>1. Úvodní ustanovení</h2>
      <p>
        1.1 Tyto obchodní podmínky (dále jen „Podmínky“) upravují práva a povinnosti při užívání
        online služby {OPERATOR.serviceName} dostupné na {OPERATOR.web} (dále jen „Služba“), kterou
        provozuje:
      </p>
      <OperatorBox />
      <p>(dále jen „Provozovatel“).</p>
      <p>
        1.2 <strong>Uživatelem</strong> je podnikatel (fyzická nebo právnická osoba), který si
        založil účet ve Službě nebo byl do Služby pozván a užívá ji v rámci své podnikatelské
        činnosti. <strong>Firmou</strong> se rozumí podnikatelský subjekt (např. OSVČ nebo
        společnost), jehož doklady a evidence Uživatel ve Službě vede. <strong>Vlastníkem</strong>{" "}
        Firmy je Uživatel s rolí „vlastník“; další Uživatele (např. účetní) může Vlastník do Firmy
        pozvat. <strong>Data Uživatele</strong> jsou veškeré údaje, doklady, kontakty, přílohy a
        další obsah, které Uživatel do Služby vloží nebo v ní vytvoří.
      </p>
      <p>
        1.3 Nedílnou součástí smlouvy jsou{" "}
        <Link href="/zpracovatelska-smlouva">Zpracovatelská smlouva</Link> (zpracování osobních
        údajů v Datech Uživatele) a seznam <Link href="/subdodavatele">subdodavatelů</Link>. Jak
        zpracováváme údaje o Uživatelích samotných, popisují{" "}
        <Link href="/ochrana-osobnich-udaju">Zásady ochrany osobních údajů</Link>.
      </p>

      <h2>2. Služba je určena podnikatelům</h2>
      <p>
        2.1 Služba je určena výhradně podnikatelům pro jejich podnikatelskou činnost. Registrací
        Uživatel potvrzuje, že Službu neužívá jako spotřebitel. Ustanovení právních předpisů na
        ochranu spotřebitele se proto na smluvní vztah nepoužijí.
      </p>
      <p>
        2.2 Pokud Uživatel jedná za právnickou osobu nebo jiného podnikatele, prohlašuje, že je
        oprávněn jej zavazovat.
      </p>

      <h2>3. Registrace a uzavření smlouvy</h2>
      <p>
        3.1 Smlouva mezi Provozovatelem a Uživatelem vzniká dokončením registrace, tj. vyplněním
        registračního formuláře, vyjádřením souhlasu s Podmínkami a Zpracovatelskou smlouvou a
        potvrzením e-mailové adresy, případně prvním přihlášením přes účet Google a udělením
        souhlasu. Provozovatel uchovává záznam o tom, s jakou verzí dokumentů Uživatel souhlasil.
      </p>
      <p>
        3.2 Uživatel je povinen uvádět pravdivé a aktuální údaje. Provozovatel může registraci
        omezit (např. v době zkušebního provozu jen na pozvané uživatele) nebo ji odmítnout.
      </p>

      <h2>4. Co Služba dělá a co nedělá</h2>
      <p>
        4.1 Služba umožňuje zejména vystavovat a evidovat faktury a další doklady, vést adresář,
        ceník a sklad, evidovat přijaté doklady, platby, bankovní pohyby a pokladnu, odesílat
        doklady e-mailem, exportovat data a připojit vlastní nástroje přes API/MCP. Rozsah funkcí se
        může vyvíjet.
      </p>
      <p>
        4.2 <strong>Služba je nástroj, nikoli poradenství.</strong> Provozovatel neposkytuje
        daňové, účetní ani právní poradenství a Služba nevytváří daňová přiznání ani přehledy.
        Výpočty (např. DPH, zaokrouhlení, přepočty kurzem) a předvyplněné údaje (např. z ARES nebo
        kurzy ČNB) jsou pomůckou; jejich správnost a vhodnost pro konkrétní případ posuzuje
        Uživatel.
      </p>
      <p>
        4.3 Uživatel odpovídá za obsah a správnost dokladů vystavených ve Službě, za volbu sazeb a
        režimů DPH, kurzů a číselných řad a za splnění svých povinností podle právních předpisů,
        zejména zákona o DPH, zákona o účetnictví a zákona o daních z příjmů.
      </p>
      <p>
        4.4 <strong>Archivace.</strong> Služba není úložištěm pro zákonnou archivaci. Uživatel je
        povinen sám zajistit archivaci dokladů po dobu stanovenou právními předpisy (např. daňové
        doklady 10 let podle § 35 zákona o DPH) a k tomu využívat exporty, které Služba nabízí.
      </p>

      <h2>5. Cena</h2>
      <p>
        5.1 Služba je v současnosti poskytována <strong>bezúplatně</strong>.
      </p>
      <p>
        5.2 Provozovatel může zavést placené tarify nebo zpoplatnit některé funkce. Cenu a platební
        podmínky oznámí Uživateli nejméně 30 dní předem. Placená část Služby bude poskytována jen
        tomu Uživateli, který ji výslovně objedná; jinak má Uživatel právo smlouvu před účinností
        změny vypovědět podle čl. 13.
      </p>

      <h2>6. Účet a zabezpečení</h2>
      <p>
        6.1 Uživatel chrání své přihlašovací údaje a API klíče před zneužitím a nesdílí je s dalšími
        osobami; pro další osoby využije pozvánky do Firmy. Jednání učiněné pod účtem Uživatele nebo
        pomocí API klíče Firmy se přičítá Uživateli, resp. Firmě.
      </p>
      <p>
        6.2 Podezření na zneužití účtu Uživatel bez odkladu oznámí na{" "}
        <a href={`mailto:${OPERATOR.supportEmail}`}>{OPERATOR.supportEmail}</a>.
      </p>
      <p>
        6.3 Vlastník Firmy rozhoduje o tom, koho do Firmy pozve a s jakou rolí, a odpovídá za to,
        že pozvané osoby jsou oprávněny s daty Firmy pracovat.
      </p>

      <h2>7. Pravidla užívání</h2>
      <p>7.1 Uživatel nesmí Službu užívat zejména k:</p>
      <ul>
        <li>porušování právních předpisů nebo práv třetích osob, vystavování fiktivních či podvodných dokladů;</li>
        <li>
          rozesílání nevyžádaných obchodních sdělení (spamu); funkci odesílání e-mailů lze užívat
          jen ke komunikaci o dokladech s vlastními obchodními partnery;
        </li>
        <li>vkládání škodlivého kódu, obcházení zabezpečení, přístupu k datům jiných Uživatelů;</li>
        <li>
          nepřiměřenému zatěžování Služby, automatizovanému přístupu mimo zveřejněné API a
          zátěžovým nebo bezpečnostním testům bez předchozího souhlasu Provozovatele;
        </li>
        <li>přeprodeji Služby nebo jejímu zpřístupnění třetím osobám mimo pozvánky do Firmy.</li>
      </ul>
      <p>
        7.2 Při porušení pravidel může Provozovatel přiměřeně omezit funkce (např. odesílání
        e-mailů nebo API), pozastavit účet nebo smlouvu ukončit podle čl. 13.
      </p>

      <h2>8. Data Uživatele</h2>
      <p>
        8.1 Data Uživatele patří Uživateli. Provozovatel je užívá výhradně za účelem poskytování,
        zabezpečení a podpory Služby a podle Zpracovatelské smlouvy.
      </p>
      <p>
        8.2 Data Uživatele jsou uložena v Evropské unii. Seznam subdodavatelů a místo uložení dat
        jsou uvedeny na stránce <Link href="/subdodavatele">Subdodavatelé</Link>.
      </p>
      <p>
        8.3 Uživatel může svá data kdykoli exportovat (exporty dokladů a kompletní export dat Firmy
        v sekci „Účet a data“). Provozovatel provádí pravidelné zálohy pro obnovu po havárii;
        zálohy nejsou určeny k obnově jednotlivých záznamů smazaných Uživatelem.
      </p>
      <p>
        8.4 Ve vztahu k osobním údajům obsaženým v Datech Uživatele je Uživatel správcem a
        Provozovatel zpracovatelem; jejich zpracování upravuje Zpracovatelská smlouva.
      </p>

      <h2>9. API, MCP a služby třetích stran</h2>
      <p>
        9.1 Vlastník Firmy může vytvořit API klíč a připojit vlastní nástroje (např. AI agenty přes
        MCP). Za výběr těchto nástrojů, za data, která jim zpřístupní, a za operace, které přes API
        provedou, odpovídá Uživatel. Poskytovatelé takových nástrojů nejsou subdodavateli
        Provozovatele.
      </p>
      <p>
        9.2 Služba využívá veřejné zdroje (ARES, kurzy ČNB) a na pokyn Uživatele importuje data z
        jiných systémů (např. iDoklad). Provozovatel neodpovídá za dostupnost a správnost dat
        třetích stran.
      </p>
      <p>
        9.3 Provozovatel může API omezit (např. limity počtu požadavků) nebo jej měnit; podstatné
        změny oznámí s přiměřeným předstihem.
      </p>

      <h2>10. Dostupnost a podpora</h2>
      <p>
        10.1 Provozovatel vynakládá přiměřené úsilí, aby Služba byla dostupná a funkční, negarantuje
        však nepřetržitou dostupnost. Plánovanou údržbu se snaží provádět mimo pracovní dobu.
      </p>
      <p>
        10.2 Podpora je poskytována e-mailem na{" "}
        <a href={`mailto:${OPERATOR.supportEmail}`}>{OPERATOR.supportEmail}</a> v pracovní dny.
      </p>

      <h2>11. Odpovědnost</h2>
      <p>
        11.1 Provozovatel neodpovídá za škodu vzniklou zejména (a) nesprávnými nebo neúplnými údaji
        zadanými Uživatelem, (b) nesplněním zákonných povinností Uživatele (daňových, účetních,
        archivačních), (c) výpadky nebo chybami služeb třetích stran mimo kontrolu Provozovatele,
        (d) užitím Služby v rozporu s Podmínkami, (e) vyšší mocí.
      </p>
      <p>
        11.2 Provozovatel neodpovídá za ušlý zisk ani za nepřímé a následné škody. Celková
        odpovědnost Provozovatele za škodu vůči Uživateli je omezena částkou odpovídající úplatě,
        kterou Uživatel Provozovateli zaplatil za posledních 12 měsíců, nejméně však 10 000 Kč.
      </p>
      <p>
        11.3 Omezení podle čl. 11.1 a 11.2 se nepoužije na újmu způsobenou úmyslně nebo z hrubé
        nedbalosti, na újmu na přirozených právech člověka ani v jiných případech, kdy zákon omezení
        nepřipouští (§ 2898 občanského zákoníku).
      </p>

      <h2>12. Duševní vlastnictví</h2>
      <p>
        Software, design a označení {OPERATOR.serviceName} jsou chráněny právy Provozovatele.
        Uživatel získává po dobu trvání smlouvy nevýhradní, nepřevoditelné oprávnění Službu užívat v
        souladu s Podmínkami. Ochranné známky třetích stran (např. iDoklad, Pohoda) jsou uvedeny
        pouze k označení kompatibility a patří jejich vlastníkům.
      </p>

      <h2>13. Trvání a ukončení smlouvy</h2>
      <p>13.1 Smlouva se uzavírá na dobu neurčitou.</p>
      <p>
        13.2 Uživatel může smlouvu kdykoli ukončit zrušením účtu v sekci „Účet a data“ nebo
        e-mailem na {OPERATOR.supportEmail}.
      </p>
      <p>
        13.3 Provozovatel může smlouvu vypovědět s výpovědní dobou 30 dní oznámenou e-mailem. Při
        podstatném porušení Podmínek (zejména čl. 7) může smlouvu ukončit s okamžitou účinností.
      </p>
      <p>
        13.4 Při ukončení smlouvy Provozovatelem umožní Provozovatel Uživateli po dobu nejméně 30
        dní export dat, ledaže tomu brání závažné porušení Podmínek nebo právní předpis. Po
        ukončení smlouvy jsou data smazána podle Zpracovatelské smlouvy; smazání účtu je nevratné.
      </p>

      <h2>14. Změny Podmínek</h2>
      <p>
        14.1 Provozovatel může Podmínky, Zpracovatelskou smlouvu a seznam subdodavatelů přiměřeně
        měnit, zejména z důvodu změny právních předpisů, rozvoje Služby nebo bezpečnosti (§ 1752
        občanského zákoníku).
      </p>
      <p>
        14.2 Změnu oznámí e-mailem nebo ve Službě nejméně 30 dní před její účinností. Uživatel, který
        se změnou nesouhlasí, má právo smlouvu před účinností změny vypovědět. Pokud Službu po
        účinnosti změny dále užívá, je vyzván k vyjádření souhlasu s novým zněním; bez souhlasu
        nelze Službu dále užívat, export dat však zůstává umožněn.
      </p>

      <h2>15. Rozhodné právo a spory</h2>
      <p>
        15.1 Smluvní vztah se řídí právem České republiky, zejména zákonem č. 89/2012 Sb., občanský
        zákoník.
      </p>
      <p>
        15.2 Spory budou řešeny přednostně smírně. K jejich rozhodování jsou příslušné obecné soudy
        České republiky, místně příslušný je soud podle sídla Provozovatele.
      </p>

      <h2>16. Závěrečná ustanovení</h2>
      <p>
        16.1 Komunikace probíhá elektronicky, zejména e-mailem na adresu uvedenou v účtu Uživatele a
        na {OPERATOR.supportEmail}.
      </p>
      <p>
        16.2 Je-li některé ustanovení neplatné nebo neúčinné, ostatní ustanovení zůstávají v
        platnosti a smluvní strany jej nahradí ustanovením, které se mu svým účelem nejvíce blíží.
      </p>
    </LegalDoc>
  );
}
