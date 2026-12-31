# Členění DPH

Členění DPH říká účetní, na který řádek přiznání položka patří. Je to účetní údaj: **nikdy nemění sazbu, základ ani daň** a netiskne se na PDF. Kódy odpovídají iDokladu. Manymi přiznání k DPH negeneruje.

Číselník a pravidla jsou v `src/lib/domain/vat-classification.ts`.

## Prodej (14 kódů)

| Kód | Význam |
| --- | --- |
| `0U` | Doklady bez vlivu na DPH (na výstupu) |
| `01-02` | Dodání zboží nebo poskytnutí služby s místem plnění v tuzemsku |
| `01-02c` | Tuzemské plnění – cestovní služba |
| `01-02p` | Tuzemské plnění – použité zboží |
| `20` | Dodání zboží do jiného členského státu |
| `21` | Poskytnutí služby osobě registrované k dani v jiném členském státě |
| `22` | Vývoz zboží |
| `23` | Dodání nového dopravního prostředku neregistrované osobě v jiném členském státě |
| `24` | Zasílání zboží do jiného členského státu |
| `25` | Přenesení daňové povinnosti – dodavatel |
| `26` | Ostatní uskutečněná plnění s nárokem na odpočet daně |
| `26z` | Zvláštní režim pro investiční zlato |
| `31` | Třístranný obchod – dodání zboží prostřední osobou |
| `50` | Plnění osvobozená od daně bez nároku na odpočet daně |

## Nákup (17 kódů)

| Kód | Význam |
| --- | --- |
| `0P` | Doklady bez vlivu na DPH (na vstupu) |
| `03-04` | Pořízení zboží z jiného členského státu |
| `05-06` | Přijetí služby od osoby registrované k dani v jiném členském státě |
| `07-08` | Dovoz zboží |
| `09` | Pořízení nového dopravního prostředku |
| `10-11` | Přenesení daňové povinnosti – odběratel |
| `12-13` | Ostatní plnění, u kterých přiznává daň příjemce |
| `30` | Třístranný obchod – pořízení zboží prostřední osobou |
| `32` | Dovoz zboží osvobozený podle § 71g |
| `40-41` | Přijatá plnění od plátců – v plné výši |
| `40-41k` | Přijatá plnění od plátců – krácený odpočet |
| `40-41m` | Přijatá plnění od plátců – majetek – v plné výši |
| `40-41mk` | Přijatá plnění od plátců – majetek – krácený odpočet |
| `42` | Dovoz, správcem daně je celní úřad – v plné výši |
| `42k` | Dovoz, správcem daně je celní úřad – krácený odpočet |
| `42m` | Dovoz, správcem daně je celní úřad – majetek – v plné výši |
| `42mk` | Dovoz, správcem daně je celní úřad – majetek – krácený odpočet |

## Kde se vyplňuje

- **Položka vydaného dokladu**: editor faktury. Bez ruční volby platí „Podle režimu“.
- **Ceník**: výchozí kód položky, převezme se do dokladu.
- **Nákup**: formulář, převod z Inboxu i MCP. Kód se doplní hned při zápisu a ukládá se do `purchases.items_json`.
- **Oprava po vystavení**: detail faktury (Daňové údaje a audit) a seznam nákupů → Upravit. Změní se jen členění, zapíše se auditní událost `vat_classification_changed`. Uzavřené období, storno a role účetní změnu nedovolí. Pokud členění mezitím změnil někdo jiný, uložení skončí chybou 409 a nic nepřepíše.

**Neplátce DPH** pole nevidí a kód se mu neukládá. REST API ho ignoruje, MCP vrátí chybu.

## Výchozí hodnoty

`NULL` znamená neurčeno, `0U` / `0P` je výslovné „bez vlivu na DPH“.

| Režim | Prodej | Nákup |
| --- | --- | --- |
| Tuzemsko se sazbou nad 0 % (plátce) | `01-02` | `40-41` (český dodavatel, plný odpočet) |
| Tuzemské přenesení (§ 92a) | `25` | `10-11` (český dodavatel) |
| Služba do / z EU | `21` | `05-06` |
| Zboží do / z EU | `20` | `03-04` |
| Vývoz zboží | `22` | neurčeno |
| Osvobozeno bez nároku na odpočet | `50` | neurčeno |
| Mimo předmět DPH | `0U` | neurčeno |
| Knihy, služby mimo EU, 0 % bez důvodu, dovoz | neurčeno | neurčeno |

- Koncept, nabídka a záloha ukládají jen ruční volbu. Výsledný kód se zafixuje vystavením.
- Kopie, dobropis, vyúčtování a převod nabídky přebírají jen ruční volbu; ostatní se určí znovu podle režimu nového dokladu.
- Dodavatel bez země i DIČ se za českého nepovažuje, tuzemský nákup pak zůstane neurčený.
- Neznámý kód nebo kód opačného směru se odmítne. Neobvyklá kombinace s režimem a neurčené členění jen upozorní.
- Doklady vzniklé před migrací mají členění neurčené, zpětně se nedopočítává.

## Exporty

- **POHODA XML**: kód se převede na zkratku z agendy Členění DPH. Zkratky se nastavují pro každou firmu v Nastavení → Export & import (`companies.pohoda_vat_map_json`), běžné mají výchozí hodnotu (`DEFAULT_POHODA_VAT_IDS`). **Výchozí zkratky je potřeba ověřit s účetní.** Stejný kód na všech položkách jde na hlavičku, odchylky na řádky. Nákup s různými kódy se rozepíše podle sazby a kódu. Každá skupina má základ a daň svých položek (uložené částky mají přednost před přepočtem z ceny), na součet dokladu se dorovnává jen haléřový rozdíl.
- **Kód bez zkratky**: `GET/POST /api/exports` vrátí 409 `pohoda_vat_unmapped` se seznamem dokladů. Uživatel doplní zkratku, nebo export potvrdí (`allowUnmapped`); kód se pak do XML nezapíše.
- **CSV po položkách** (`/api/exports?format=vat-lines`): prodej i nákup s kódem, popisem a zkratkou. Částky importovaných nákupů jsou uložené hodnoty, nepřepočítávají se.
- **ISDOC** pro členění nemá pole, beze změny.

## MCP

`vatClassification` přijímají položky `create_invoice`, `update_invoice_draft` (`null` = podle režimu) a `create_received_invoice`; vracejí ho `get_invoice`, `get_received_invoice` a `update_invoice_draft`.

## Databáze

Delta migrace 39 přidává tři nullable sloupce: `invoice_items.vat_classification`, `catalog_items.vat_classification`, `companies.pohoda_vat_map_json`. Verze 38 patří EET (PR #45). Migrátor při startu doplní každou verzi, která v databázi chybí, i když už má vyšší; na pořadí sloučení proto nezáleží.

## Co chybí

- Pokladní doklady členění nemají.
- Import z iDokladu kódy zatím nepřebírá.
- XML nebylo ověřené skutečným importem do POHODY.
