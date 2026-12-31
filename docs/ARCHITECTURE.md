# Manymi — Clean-Room architektura

Technický přehled současné implementace české fakturace. Design systém je v [`design/DESIGN.md`](../design/DESIGN.md); historický průzkum a funkční specifikace v ostatních souborech `docs/` nejsou inventářem implementovaných funkcí.

## 1. Stack a autentizace

- **Next.js 15 (App Router), React 19, TypeScript**, Tailwind CSS 4 a komponenty Radix UI.
- **Better Auth** (`better-auth`) spravuje identity a sessions přímo v naší EU databázi (tabulky `auth_users`, `auth_sessions`, `auth_accounts`, `auth_verifications`, `auth_rate_limits`). Konfigurace je v `src/lib/better-auth.ts` (e-mail + heslo s povinným ověřením e-mailu, volitelně Google, rate limiting v DB, telemetrie vypnutá), handler na `/api/auth/[...all]`. Stránky: `/sign-in`, `/sign-up`, `/zapomenute-heslo`, `/nove-heslo`, `/souhlas`, `/ucet`.
- `src/middleware.ts` dělá optimistickou kontrolu session cookie (`manymi.session_token`) a CSRF kontrolu originu u zápisových `/api/*` požadavků. Veřejné cesty jsou v jednom seznamu `PUBLIC_PATHS` (přihlášení, právní stránky, `/api/auth`, `/api/health`, `/api/mcp`); MCP má vlastní Bearer autentizaci. Bez cookie projde i `GET /api/invoices/:id/pdf` s hlavičkou `Authorization: Bearer mpdf1.…` (podepsaný přístup z `get_invoice_pdf`; token ověřuje route) a stránka `/stazeni-pdf/:id`, která token čte z fragmentu URL. Veřejnou adresu MCP `/mcp` middleware interně přepisuje (rewrite, ne redirect) na `/api/mcp`, ještě před kontrolou přihlášení.
- `src/lib/auth.ts` ověří session (`getSessionUser`), propojí `userId` s členstvím ve firmách (`owner` / `accountant`), přijímá pozvánky (atomicky, jednorázově), vytváří výchozí firmu a načítá aktivní firmu z preferencí. `(app)/layout.tsx` vyžaduje souhlas s aktuální verzí právních dokumentů (`legal_acceptances`). `src/lib/access.ts` kontroluje `ALLOWED_EMAILS` (`*` = otevřená registrace), `src/lib/permissions.ts` role a vlastnictví odkazovaných záznamů. API handlery kontrolují firemní kontext přes `getAuthContext()`.
- **PostgreSQL (Supabase), Drizzle ORM a `postgres`**. Klient v `src/db/index.ts` vzniká líně; `ensureDatabaseReady()` inicializuje schéma pomocí SQL pod advisory lockem. Pro serverless se používá transaction pooler s `prepare: false`.
- **PDFKit + lokální fonty** generují vektorové A4 PDF; `qrcode` kóduje skutečný SPAYD QR. ČNB poskytuje měnové kurzy, ARES údaje firem, `mailer.ts` odesílání e-mailů. Vitest pokrývá doménu, PDF a MCP.

## 2. Moduly a routy

| Modul | Stránky a funkce |
| --- | --- |
| Přehled | `/`: měsíční a roční KPI, graf fakturace, pohledávky a závazky, poslední doklady a onboarding firmy. |
| Prodej | `/faktury`: záložky Faktury, Zálohy, Daňové doklady, Dobropisy, Nabídky, Prodejky, Pravidelné, Šablony. Parametry `typ` a `stav` nastavují počáteční záložku a filtr. `/faktury/nova` podporuje `docType`, `contactId`, `templateId`; `/faktury/[id]` zobrazuje detail nebo editor konceptu. |
| Nákup | `/nakup`: Přijaté faktury, Účtenky, Inbox s nahráváním a převodem na náklad. |
| Ceník | `/cenik`: položky ceníku, skladové pohyby a prodej po položkách. |
| Finance | `/finance`: banka (CSV import, automatické i ruční párování), pokladna, úhrady a přehled EET. `?tab=eet` otevře EET, viz [`eet.md`](eet.md). |
| Kontakty | `/kontakty`: adresář, obrat, historie e-mailů; `/api/ares/[ico]` ověřuje IČO a načítá ARES. |
| Nastavení | `/nastaveni`: firma, účty, číselné řady, export/import, firmy a pozvánky, MCP & API. `?tab=` přijímá `company`, `bank`, `sequences`, `eet`, `export`, `companies`, `mcp`. |
| MCP | `/mcp` (rewrite na `/api/mcp`): firemní JSON-RPC rozhraní se šestnácti nástroji (viz níže). |

### API inventář

- `/api/invoices`, `/api/invoices/bulk`, `/api/invoices/[id]` a podcesty `actions`, `payments`, `attachments`, `pdf`, `isdoc`: doklady, převody, hromadné akce, úhrady a exporty.
- `/api/recurring`, `/api/templates`: pravidelné předpisy a šablony.
- `/api/purchases`, `/api/inbox`: náklady a zpracování příchozích souborů.
- `/api/catalog`, `/api/bank`, `/api/cash`: ceník/sklad, bankovní pohyby a pokladna.
- `/api/eet`, `/api/eet/notice`: úhrady podléhající EET (JSON, CSV, změna příznaku) a skrytí upozornění.
- `/api/contacts`, `/api/contacts/[id]`, `/api/ares/[ico]`, `/api/cnb`: kontakty a veřejné registry/kurzy přes server.
- `/api/settings`, `/api/settings/invitations`, `/api/settings/api-keys`, `/api/companies`, `/api/companies/switch`: firemní nastavení, členství a klíče.
- `/api/vat-classification`: oprava členění DPH na vystaveném dokladu nebo nákupu, viz [`vat-classification.md`](vat-classification.md).
- `/api/exports`, `/api/emails`, `/api/health`, `/api/mcp`: účetní exporty, e-mailová historie, diagnostika a MCP.

## 3. Datový model

`src/db/schema.ts` aktuálně definuje **23 tabulek**. Finanční částky jsou celočíselné haléře (`*Minor`), množství tisíciny (`quantityMilli`, 1 ks = 1000).

| Tabulky | Účel |
| --- | --- |
| `user_preferences` | Aktivní firma podle `userId` (sloupec `clerk_user_id`). |
| `companies` | Právní údaje a výchozí fakturační/e-mailové nastavení firmy. |
| `company_memberships` | Členství uživatele ve firmě a role (sloupec `clerk_user_id` = ID z `auth_users`). |
| `company_invitations` | Pozvánky podle e-mailu, role a přijetí. |
| `bank_accounts` | Firemní účty, IBAN, SWIFT a měna. |
| `number_sequences` | Číselné řady podle firmy, typu dokladu, prefixu a roku; `pattern` určuje polohu a délku roku v čísle (řady bez roku sdílejí čítač napříč roky). |
| `contacts` | Adresář s údaji ARES a fakturačními preferencemi. |
| `invoices` | Prodejní doklady, stavy, měny, součty a snapshoty dodavatele/odběratele/účtu. |
| `invoice_items` | Řádky dokladu, množství, ceny, DPH a členění DPH (`vat_classification`). |
| `document_attachments` | Přílohy faktur/nákupů s obsahem v Base64. |
| `invoice_templates` | Šablony dokladů a položek. |
| `recurring_invoices` | Opakované předpisy, intervaly, ukončení a volby odeslání. |
| `email_logs` | Historie odesílání a obsah e-mailů. |
| `purchases` | Přijaté faktury/účtenky, dodavatelský snapshot, položky JSON a úhrada. |
| `inbox_items` | Nahrané soubory, vytěžené údaje a stav zpracování. |
| `catalog_items` | Ceník, SKU/EAN, cena, výchozí členění DPH a skladové nastavení. |
| `stock_movements` | Příjmy/výdeje množství a vazba na zdrojový doklad. |
| `payments` | Samostatné platby, způsob s okolností (`channel`) a příznak `subject_to_eet`. |
| `payment_allocations` | Alokace částek plateb na faktury. |
| `bank_transactions` | Bankovní pohyby, stav párování a vazby na doklady/platby. |
| `cash_registers` | Pokladny s měnou a počátečním zůstatkem. |
| `cash_vouchers` | Příjmové/výdajové pokladní doklady. |
| `api_keys` | Firemní klíče: prefix, SHA-256 hash, poslední použití a revokace. |

Doklady mají životní stav `draft` / `issued` / `cancelled`; stav úhrady (`sent`, `partial`, `overdue`, `paid`) se odvozuje z částek a splatnosti v `domain/invoice-status.ts`. Snapshoty chrání obsah vystaveného dokladu před pozdější změnou kontaktu nebo firmy.

## 4. Struktura `src/`

```text
src/
├── app/
│   ├── layout.tsx, globals.css
│   ├── sign-in/[[...sign-in]]/page.tsx
│   ├── sign-up/[[...sign-up]]/page.tsx
│   ├── (app)/                         # chráněný layout a loading skeleton
│   │   ├── page.tsx                   # Přehled
│   │   ├── faktury/                   # seznam, nova, [id]
│   │   ├── nakup/, cenik/, finance/
│   │   └── kontakty/, nastaveni/
│   └── api/                          # handlery uvedené v inventáři
├── assets/fonts/                     # Archivo a Inter pro PDF
├── components/                       # AppShell, klientské moduly, A4 náhled, graf
│   └── ui/                           # sdílené UI komponenty
├── db/
│   ├── index.ts                      # lazy klient a SQL bootstrap
│   └── schema.ts                     # Drizzle tabulky a typy
├── lib/
│   ├── auth.ts, better-auth.ts, access.ts, permissions.ts, account.ts, legal/
│   ├── domain/                       # money, czech, ares, cnb, exports,
│   │                                 # invoice-status, recurring, bank-and-inbox
│   │   └── __tests__/
│   ├── mcp/server.ts, mcp/__tests__/
│   ├── pdf/invoice-pdf.ts
│   └── mailer.ts, demo-seed.ts, utils.ts
└── middleware.ts
```

### Změna databázového schématu

Schéma je v `src/db/index.ts` a provádí ho `ensureDatabaseReady()` podle řádků v `manymi_schema_meta`:

- **Prázdná databáze nebo verze starší než 29:** plný `BOOTSTRAP_STATEMENTS` a pak všechny delty.
- **Verze 29 a novější:** jen chybějící verze z `DELTA_MIGRATIONS`. Historické přepočty dat z bootstrapu se už nikdy neopakují.

**Každá změna schématu = nová verze v `DELTA_MIGRATIONS`**, `SCHEMA_VERSION` se zvýší sama. `BOOTSTRAP_STATEMENTS` i vydané delty jsou zmrazené. Nový sloupec přidejte i do `schema.ts` a otisk nové verze do `src/db/__tests__/schema-version.test.ts`. Změna `SUPERADMIN_EMAILS` potřebuje deltu, která na existující databázi upraví role.

Migrace běží v jedné transakci pod advisory lockem. Delta čeká na zámky nejvýše 5 s a příkaz běží nejvýše 30 s; při chybě se vše vrátí, do logu jde `Database schema migration failed` a zkusí to další požadavek.

## 5. MCP

`src/lib/mcp/server.ts` implementuje Streamable HTTP JSON-RPC 2.0 (verze protokolu `2025-03-26`), obsluhované přes `/api/mcp` (veřejně `https://app.manymi.cz/mcp`, middleware rewrite). GET vrací veřejný popis endpointu a seznam nástrojů; POST vyžaduje klíč. OAuth se na MCP neinzeruje: žádná `/.well-known/oauth-*` metadata a 401 má jen `WWW-Authenticate: Bearer realm="Manymi MCP"` bez `resource_metadata`. Klíč `mnm_live_…` se předává jako `Authorization: Bearer …`; ověřuje se hash a revokace v `api_keys`, kontextem je firma klíče.

| Nástroj | Funkce |
| --- | --- |
| `get_dashboard_summary` | Měsíční/roční fakturace, neuhrazené a po splatnosti, informativní DPH na výstupu. |
| `list_invoices` | Seznam s filtrem stavu (`draft`/`issued`/`cancelled` i odvozené `sent`/`partial`/`overdue`/`paid`), rozsahem data vystavení a DUZP (`issueDateFrom/To`, `duzpFrom/To`, v SQL), hledáním a limitem. |
| `get_invoice` | Detail podle ID/čísla, položky (se stabilním `id` a `index` pro `update_invoice_draft`), `updatedAt`, `contactId`, původ účtu, úhrady a cesta k PDF. |
| `get_invoice_pdf` | PDF dokladu podle `id` nebo `number` jako vložený zdroj (`application/pdf`, base64) + metadata s `download` (URL bez tokenu, hlavička `Authorization`, hotový `curl`, `browserUrl`; 15 min); celá odpověď nejvýše 4 MB, větší PDF jen přes `download` (streamované stažení). |
| `create_invoice` | Koncept nebo vystavení, odběratel z adresáře (`contactId`) nebo ARES, měna a bankovní účet (výslovně, jinak výchozí odběratele), výpočet DPH a QR, volitelně členění DPH položek (`vatClassification`). |
| `update_invoice_draft` | Úprava konceptu: měna (nový kurz ČNB), bankovní účet, VS/KS/SS, číslo objednávky, poznámky, splatnost, sleva, QR a popis / množství / jednotka / cena / členění DPH položek (podle `id`, nebo `index`), volitelně `expectedUpdatedAt`. Zapíše auditní událost `draft_updated`. Vystavené a stornované doklady odmítne. |
| `list_bank_accounts` | Bankovní účty firmy (id, číslo, IBAN, SWIFT, měna, výchozí) pro `bankAccount`. |
| `record_payment` | Plná nebo částečná úhrada vystavené faktury, okolnost platby (`channel`) a příznak EET (`subjectToEet`), viz [`eet.md`](eet.md). |
| `list_contacts` | Firemní kontakty s hledáním, výchozí splatností, měnou a účtem. |
| `create_contact` | Nový odběratel (ARES podle IČO), včetně výchozí měny a výchozího účtu firmy; duplicitní IČO / DIČ odmítne. |
| `update_contact` | Úprava odběratele včetně výchozí měny a účtu (`null` je vymaže). |
| `lookup_ares` | Validace IČO a načtení veřejných údajů ARES. |
| `list_received_invoices` | Přijaté faktury: filtr stavu úhrady, dodavatele, vystavení a splatnosti, stránkování (`limit`, `offset`). |
| `get_received_invoice` | Detail přijaté faktury: položky, DPH, kurz, úhrady a metadata příloh (bez obsahu). |
| `create_received_invoice` | Zápis přijaté faktury včetně zahraničního dodavatele, cizí měny, přenesení daňové povinnosti, členění DPH položek a PDF. |
| `record_received_payment` | Plná nebo částečná úhrada přijaté faktury. |

**Měny v odpovědích:** pole bez přípony (`subtotal`, `vatTotal`, `total`, `paid`, `remaining`, `unitPrice`, …) jsou v měně dokladu (`currency`). Pole s příponou `Czk` jsou tytéž částky přepočtené do Kč uloženým kurzem dokladu (`resolveStoredCzkMinor`); u CZK dokladů jsou shodná, u cizí měny bez platného kurzu 0.

**Výchozí měna a účet odběratele:** kontakt má volitelné `default_currency` (podporovaná měna, viz níže) a `default_bank_account_id` (účet firmy, `ON DELETE SET NULL`; delta migrace 31, nové sloupce nullable, bez nové tabulky). Validace i zápis úpravy jsou společné pro web (`/api/contacts/:id`) i MCP (`updateContactRow` v `src/lib/domain/contact-defaults.ts`, jedna transakce se zámkem řádku kontaktu): účet musí patřit firmě a je-li zadaná i měna, musí být v ní. Pořadí pro doklad sdílí editor, stránka nové faktury i MCP (`src/lib/domain/bank-account-choice.ts`):

- **Měna:** výslovná hodnota na dokladu > výchozí měna odběratele (jinak měna jeho výchozího účtu) > výchozí měna firmy > CZK, všude stejně (`resolveDocumentCurrency` v `src/lib/domain/currencies.ts`: stránka nové faktury, editor po změně odběratele, MCP `create_invoice`).
- **Podporované měny:** CZK a měny denního kurzovního lístku ČNB (`SUPPORTED_CURRENCIES`, bez XDR). Jiný kód (např. `ZZZ`) je chyba vstupu (400) v kontaktech, REST (`POST/PATCH /api/invoices`), MCP i v doméně při změně měny konceptu. Starší koncept v měně mimo seznam si ji ponechá a s ručním kurzem jde uložit i vystavit. Dočasný výpadek ČNB u podporované měny chybou není: koncept se uloží s varováním a nulovým kurzem, při vystavení se kurz vyžaduje.
- **Účet:** výslovný účet na dokladu > výchozí účet odběratele (i když je v jiné měně než doklad; editor i MCP na to upozorní) > výchozí účet firmy, pokud je v měně dokladu > jiný účet firmy v měně dokladu (i CZK) > výchozí účet firmy.
- **Původ účtu:** doklad ukládá `invoices.bank_account_source` (`explicit` / `contact` / `currency` / `default`; delta migrace 32, nullable sloupec, bez nové tabulky). `bank_account_source_ref` (delta migrace 33, nullable) je otisk účtu, ke kterému se původ zapsal: liší-li se od snapshotu dokladu, účet změnila verze aplikace, která původ neukládá (souběh při nasazení), a bere se jako výslovný (`trustedBankAccountSource`). Změna účtu bez uvedeného původu (starší klient, přímé volání API) se ukládá jako `explicit`. Výslovně zvolený účet (ruční výběr v editoru, `bankAccount` v MCP) zůstává i po změně měny nebo odběratele; automatický se vybere znovu. U dokladů s `NULL` (vzniklé dřív) se účet bere jako automatický, jen pokud odpovídá pravidlu (`effectiveBankAccountSource`), jinak jako výslovný. Stejné vyhodnocení používá editor i MCP.
- **Účet firmy podle dokladu:** `findAccountForSnapshot` páruje snapshot s IBAN jen přesnou shodou IBAN (stejné číslo v jiné bance je jiný účet), bez IBAN jen jednoznačným číslem účtu. Bez shody doklad drží svůj snapshot. Platí pro editor, MCP i vyúčtování zálohy.
- **Editor:** výběr odběratele předvyplní jeho měnu a účet, dokud je uživatel na dokladu ručně nezměnil; přepnutí na odběratele bez preference vrátí měnu firmy. Měna uloženého konceptu, šablony a vyúčtování zálohy se výběrem odběratele nemění a navázaný doklad měnu nemění. Účet se po změně měny nebo odběratele vybere znovu, jen pokud nebyl zvolen výslovně.
- **MCP:** `create_invoice` najde odběratele podle `contactId`, jinak podle IČO / DIČ (viz Kontakt a odběratel), a doklad na něj naváže (výchozí splatnost a sleva odběratele platí také). Zadané IČO / DIČ v rozporu s nalezeným kontaktem je chyba (doklad by nesl identifikátory jednoho subjektu a e-mail a výchozí hodnoty jiného). `update_invoice_draft` s `currency` načte kurz ČNB k DUZP znovu (CZK = 1:1), ceny položek nechá číselně stejné a automatický účet vybere znovu. Navázaný doklad (záloha, původní doklad) měnu změnit nesmí.
- **Vazba na kontakt:** `PATCH /api/invoices/:id` přijímá `contactId` (ověří se proti firmě, `null` vazbu zruší) a uloží ho jednou aktualizací se snapshotem odběratele, takže koncept nemá údaje jednoho odběratele a vazbu na jiného.

**Jazyk dokladu:** `invoices.print_language` (`cs` / `en`) určuje jazyk celého PDF i náhledu. Kontakt má volitelné `contacts.default_language` (delta migrace 35, nullable, bez nové tabulky; `NULL` = čeština). Pravidla jsou v `src/lib/domain/document-language.ts`:

- **Pořadí:** jazyk zvolený na dokladu > výchozí jazyk odběratele > čeština (`resolveDocumentLanguage`), stejně v aplikaci, REST i MCP, pro fakturu, zálohu, nabídku i prodejku. Doklady odvozené z jiného (dobropis, vrubopis, vyúčtování, daňový doklad k platbě, převod nabídky, duplikát) berou jazyk odběratele, a nemá-li ho nastavený, jazyk zdroje (`followUpDocumentLanguage`). `companies.default_print_lang` se nepoužívá.
- **Editor:** jazyk se předvyplní podle odběratele, dokud ho uživatel nepřepne; u uloženého konceptu se výběrem odběratele nemění. `printLanguageSource: "auto"` v rozporu s navázaným kontaktem je 409 jako u měny.
- **MCP:** `language` přijímá `create_invoice`, `update_invoice_draft`, `create_contact` a `update_contact` (u kontaktu `null` výchozí jazyk zruší), vrací ho `get_invoice`, `list_contacts` i odpověď vytvoření (s `languageSource`). Změna jazyka konceptu změní jen `print_language` a zákonný text `vat_clause`; částky, měna, kurz, účet, VS a položky zůstanou.
- **Co je v jazyce dokladu:** název dokladu, popisky, zákonné texty (přenesení daňové povinnosti, osvobození), rekapitulace DPH, patička, popisky QR, stát, formát částek a dat, systémové texty záloh a vyúčtování, výchozí poděkování, běžné jednotky (`localizeUnit`: ks → pcs, hod → hrs, den → days, u množství 1 jednotné číslo; v databázi i ISDOC zůstává původní jednotka) a zápis v rejstříku. Texty zadané uživatelem (položky, vlastní jednotky, vlastní poznámky) se nepřekládají.
- **Zápis v rejstříku (§ 435 OZ):** anglické znění z nastavení firmy (`companies.registry_note_en`, delta migrace 36, nullable) > překlad ustáleného znění (ARES, soud s oddílem a vložkou, živnostenský rejstřík) > původní text. Ukládá se do snapshotu dodavatele; starší doklad si ho při tisku doplní z nastavení, jen pokud se jeho české znění shoduje (`withRegistryNoteEn`).
- **Patička PDF:** nevejde-li se na řádek, je zápis v rejstříku zvlášť a kontakty pod ním; e-mail ani telefon se nedělí (`layoutFooter`). Patička má nejvýš čtyři řádky, slovo delší než řádek se rozdělí po znacích a zkrácený text končí „…“. Nastavení na zápis delší než 200 znaků předem upozorní.
- **Věta o vyúčtování zálohy** se neukládá. PDF a MCP ji vždy složí z uložených odpočtů, čísla zálohy, měny a jazyka dokladu (`loadSettlementNote`), PDF ji tiskne nad úvodním textem. Sloupec `invoices.settlement_note` (delta migrace 37, nullable) je jen příznak, že větu skládá aplikace; jeho obsah se nikdy netiskne, takže nezastará ani při vystavení starší verzí aplikace během nasazení. `NULL` = doklad zálohu nevyúčtovává, nebo je starší: vystavený se tiskne beze změny; koncept se převede, jen když se celý úvodní text rovná znění, které aplikace složila z jeho uložených odpočtů (`splitSettlementNote`), jinak zůstane textem uživatele. Text uživatele (`note_before`) se neprohledává ani nepřepisuje, jen z přijatého úvodního textu se odebere přesné znění věty na začátku (`incomingSettlementNote`, editor starší verze). `POST /api/invoices` pro vyúčtování zálohy vyžaduje `expectedAmounts`, jinak vrátí 409 s výzvou k obnovení stránky.
- **Navazující doklad** (dobropis, vrubopis, vyúčtování, daňový doklad k platbě, převod nabídky, duplikát) má výchozí jazyk odběratele, bez něj jazyk zdrojového dokladu a teprve pak češtinu (`followUpDocumentLanguage`): oprava anglické faktury nemá být česky. Dobropis se zakládá v aplikaci, MCP nástroj na to není; existující koncept dobropisu `update_invoice_draft` upravit umí.
- **Opakované faktury** mají vlastní jazyk; formulář ho předvyplní podle odběratele.

**Bankovní účet dokladu:** `bankAccount` v `create_invoice` a `update_invoice_draft` je id účtu, číslo účtu (s kódem banky, bez něj jen pokud je jednoznačné; úvodní nuly nevadí) nebo IBAN (mezery nevadí). Hledá se jen mezi účty firmy API klíče (`src/lib/mcp/bank-accounts.ts`); cizí, neexistující nebo nejednoznačný účet je chyba a nic se neuloží. Bez `bankAccount` platí pořadí výše; mezi více účty v měně dokladu má přednost výchozí účet, pak účet ve stejné bance jako výchozí účet firmy, pak nejstarší. Odpověď nese `bankAccount` a `bankAccountSelection` (`explicit` / `contact` / `currency` / `default` / `none`), `create_invoice` navíc `contactId` a `currencySource` (`explicit` / `contact` / `default`). Snímek účtu (číslo, IBAN, SWIFT) a QR skládá doména stejně jako při výběru účtu v editoru.

**Úprava konceptu:** `update_invoice_draft` (`src/lib/mcp/invoice-draft.ts`) volá `updateOrIssueDraft` s `action: "update"`, tedy stejnou funkci jako uložení konceptu v aplikaci (`PATCH /api/invoices/:id`). Mění jen zadaná pole; položky se upravují podle stabilního `id` (doporučeno) nebo `index` a ostatní jejich vlastnosti (sazba, typ ceny, ceník, kategorie DPH) zůstávají. Součty, DPH, přepočet do Kč, slevu a QR (SPAYD / SEPA QR) přepočítá doména, včetně optimistické kontroly souběžné změny (pod zámkem řádku se znovu ověří stav i `updatedAt`, takže úprava souběžně vystaveného konceptu skončí 409); `expectedUpdatedAt` (MCP z `get_invoice`, editor z načtení stránky) se porovnává pod stejným zámkem při uložení i vystavení, takže editor otevřený před úpravou přes MCP skončí 409 a nic nepřepíše. `updatedAt` při každé úpravě roste. Validace odpovídá editoru: VS do 10 číslic, KS do 4, SS do 10, kladné množství a nezáporná cena (na dobropisu smí být záporné jedno z nich; nezměněný řádek z importu ostatní úpravy neblokuje), splatnost nejdříve v den vystavení.

- **Kurz:** úprava bez změny měny, DUZP a kurzu ponechá uložený kurz (žádné nové načtení ČNB), takže importovaný kurz ani výpadek ČNB nic nepřepíšou. Úprava, která nemění výpočet (jazyk, poznámka, účet…), nechá kurz a částky v Kč doslova, i když kurz chybí nebo je 1:1; doplní se až při změně částek, měny nebo DUZP a při vystavení. Při vystavení se kurz ověřuje jako dosud.
- **Položky:** ID uložených položek zůstávají (doména je při přepisu řádků zachová; neznámé ID dostane nové, opakované ID je chyba 400). Editor posílá ID uložených řádků zpět. Výjimku ze znamének má jen skutečně uložený řádek podle ID, nejvýš jednou.
- **Úzká úprava:** nemění-li úprava výpočet (množství, ceny, sleva, měna, zaokrouhlení, režim DPH ani výsledek), zůstanou uložené částky, rozpis DPH i položky, jen se obnoví QR z uložené částky (`keepStoredDraftAmounts`). Importovaný koncept tak nezmění částku kvůli jinému zaokrouhlení zdroje.
- **Uložené a vypočtené částky:** pravidlo sdílí doména, PDF i editor (`src/lib/domain/stored-amounts.ts`). Dokud úprava nezmění výpočet, ukazuje editor, náhled, PDF, QR i MCP uložené částky; PDF je tiskne i u vystavených importovaných dokladů bez `vat_breakdown_json`. Vystavený doklad se vždy přepočítá.
- **Potvrzení částek při vystavení:** konečné částky (`effectiveTotals`, po načtení aktuálních plateb a daňových dokladů zálohy pod zámkem) se porovnají s těmi, které uživatel viděl, uvnitř transakce těsně před vystavením: u konceptu s uloženými částkami, případně s výpočtem z odeslaných změn, u nového dokladu s `expectedAmounts` (posílá editor u vyúčtování). Rozdíl je 409 (`code: amounts_confirmation_required`, `amounts.stored` / `amounts.calculated`, `reason: stored | changed`) a projde jen s `confirmRecalculatedTotalMinor` (a `confirmRecalculatedVatTotalMinor`, je-li uvedené) rovným konečné částce, u nového dokladu s novým `expectedAmounts`. Změní-li se částka během potvrzování, vyžádá se nové. Odmítnutí vrátí celou transakci: číslo se nespotřebuje a odpočty zůstanou.
- **Rozpis DPH z uložených částek** (`storedAmountsBreakdown`): platí uložené částky řádků; chybí-li ve zdroji, doplní se z výpočtu a zbylý rozdíl smí nést jen jediná možná sazba, nikdy ne DPH u 0 %. Jinak se rozpis netiskne, PDF ukáže základ, DPH a celkem z hlavičky s upozorněním.
- **Kurz 1:1:** uložený kurz 1:1 u cizí měny bez ručního zdroje není kurz (`resolveTaxDocHistoricalRate`); použije se `exchange_rate_milli`, jinak ČNB. Výpadek ČNB vrací stejné varování při vytvoření i úpravě.
- **Kontakt a odběratel:** `src/lib/domain/contact-identity.ts` určuje kontakt jediným pravidlem `resolveContact` pro doménu, MCP i editor: výslovný kontakt > shoda IČO i DIČ > jediný neodporující kontakt se stejným IČO nebo DIČ. Víc možných kontaktů je chyba s výzvou k výběru, stáří nerozhoduje. Kontakt bez společného identifikátoru platí jen pro stejný název. Samotné `contactId` v PATCH převezme údaje kontaktu, rozpor je 400. Editor vazbu po ruční změně údajů i po načtení z ARES určí znovu a převezme měnu, účet, splatnost a slevu kontaktu, pokud je uživatel nezvolil sám. Nejednoznačný kontakt jde v editoru výslovně obejít volbou „pokračujte bez vazby na kontakt“. Při změně odběratele (IČO, DIČ, název, ARES) editor vymění celý snapshot včetně e-mailu: nový kontakt dodá svůj, bez kontaktu zůstane e-mail prázdný; ruční údaje zůstávají jen u téhož odběratele (`src/lib/domain/customer-form.ts`). E-mail zůstává jen u stejného názvu odběratele s neodporujícím IČO a DIČ. Uložený doklad proto má vždy název a e-mail téhož odběratele a pravidlo platí stejně i po znovuotevření, bez ukládání původu. Jiný název (i jiný zápis z ARES) nebo první IČO či DIČ u uloženého odběratele bez identifikátorů e-mail odebere; editor to oznámí a nabídne „Ponechat e-mail“. U nově psaného odběratele na pořadí vyplnění polí nezáleží. `POST /api/invoices` rozlišuje předvyplněné hodnoty (`currencySource: "auto"`, automatický `bankAccountSource`) od ruční volby: neodpovídají-li navázanému kontaktu, vrátí 409 a nic potichu nezmění.
- **Založení kontaktu:** nový odběratel se do adresáře uloží až vystavením dokladu (`saveContact` v POST i PATCH), koncept kontakt nezakládá. Rozepsané údaje (název jedné firmy a IČO jiné před načtením z ARES) tak v adresáři nezůstanou. Kontakt se shodným IČO, ale jiným názvem, se na doklad naváže, jeho e-mail se ale nepřebírá: editor na rozdíl názvů upozorní a nabídne pokračovat bez vazby. MCP `create_invoice` bere e-mail kontaktu jen pro stejný název a jen když `customerEmail` chybí; prázdný text znamená doklad bez e-mailu. Souběžná vystavení zakládání serializují transakčním zámkem firmy a kontakt pod ním dohledají znovu (`saveNewContact`), takže nevznikne dvakrát. Bez IČO a DIČ se kontakt nezakládá, pokud v adresáři už je někdo stejného názvu; doklad pak zůstane bez vazby.
- **Verze formuláře editoru:** editor posílá `formVersion` (`src/lib/invoice-form-version.ts`) a u konceptu i `expectedUpdatedAt`. Úplný formulář bez aktuální verze nebo u úpravy bez revize skončí v POST i PATCH 409 `form_outdated` s výzvou k obnovení stránky a nic se neuloží (editor otevřený přes nasazení). Úplný formulář = posílá `formVersion` nebo `saveContact: true`, u úpravy i odběratele a položky najednou. Úzké úpravy přes API, storno, akce z detailu a MCP se neomezují. Při změně významu polí nebo ochran formuláře zvyšte `INVOICE_FORM_VERSION`.
- **Číslo při vystavení:** koncept bez čísla řady (`KONCEPT-…`) ho dostane až vystavením (`allocateDocumentNumber`, obsazená čísla přeskočí); uložení konceptu z MCP v editoru mu číslo nepřidělí. Koncept, který už předvyplněné číslo nese, si ho nechá a čítač řady se ve stejné transakci posune za něj (`claimSequenceNumber`), nikdy zpět. Řada musí odpovídat typu dokladu a roku data vystavení: číslo z řady jiného roku nebo typu je 400, i když ho uživatel zadal ručně. Vlastní číslo mimo formát všech řad projde a čítač nemění. Editor při změně roku vystavení nabídne číslo řady nového roku (`suggestSequenceNumber`), chybějící řadu server založí při vystavení.
- **Výslovný VS:** `invoices.explicit_variable_symbol` (delta migrace 34, nullable) drží VS, který někdo zadal; platí jen při shodě s `variable_symbol`. Editor ani vystavení ho nepřepíšou, ani když se shoduje s číslicemi `KONCEPT-…`. Klient původ posílá ve `variableSymbolSource` (`explicit` / `auto`). U starších dokladů (`NULL`) je automatický VS prázdný nebo odvozený z čísla.
- **Navázaný doklad** (záloha, opravovaný doklad) musí zůstat ve své měně; hlídá doména pro aplikaci i MCP. Popis dokladu převzatý z první položky se mění s ní, vlastní zůstává.
- **Audit:** každá úprava konceptu, která něco změní (aplikace i MCP), zapíše ve stejné transakci událost `draft_updated` do `document_audit_events`: `changedFields` a u platebních údajů (číslo, účet, původ účtu, VS/KS/SS, měna, kurz, zdroj a datum kurzu, jazyk tisku, typ ceny, režim DPH, zaokrouhlení, DUZP, splatnost, způsob platby, sleva, částka) i `changes` s hodnotou před a po. U položek je seznam změněných polí včetně daňových. Texty a údaje odběratele se neukládají, jen fakt změny. MCP přidá `apiKeyId` klíče, aplikace `actorUserId`.
- **EUR QR:** u EUR se QR tvoří podle EPC069-12 (SEPA), které samostatné pole pro český VS nemá; text platby nese číslo dokladu. Popisuje to `tools/list`.

**PDF:** `get_invoice_pdf`, stažení z UI (`/api/invoices/[id]/pdf`) i příloha e-mailu používají jediný loader `buildStoredInvoicePdf` v `src/lib/pdf/invoice-pdf-loader.ts`, takže PDF je všude stejné. Koncept se vrací jako v aplikaci s vodotiskem KONCEPT, storno s vodotiskem STORNOVÁNO; metadata nesou uložený `status`. Rozpočet `MAX_MCP_RESPONSE_BYTES` (4 000 000 B) hlídá celou serializovanou JSON-RPC odpověď včetně base64 a obálky, aby zůstala s rezervou pod limitem Vercelu 4,5 MB; jinak nástroj vrátí jen metadata s `download` (`pdfEmbedded: false`).

- **Předání tokenu:** token (`src/lib/invoice-pdf-link.ts`, prefix `mpdf1.`) nese firmu, doklad a vypršení za 15 minut a je podepsaný HMAC-SHA256 klíčem odvozeným z `BETTER_AUTH_SECRET`. Nikdy není v URL: cesta i query string končí v Runtime Logs a log drainech Vercelu (pole `path` / `proxy.path`), hlavičky požadavku ne. `download` proto nese `url` bez tokenu (`/api/invoices/:id/pdf?download=1`), `headers.Authorization: Bearer mpdf1.…` a hotový `curl` (agent tak PDF stáhne jedním příkazem a přiloží k e-mailu). Pro člověka je `browserUrl` = `/stazeni-pdf/:id#mpdf1.…`: fragment za `#` prohlížeč serveru neposílá; stránka token přečte, z adresy ho odstraní a PDF stáhne stejnou hlavičkou (`Referrer-Policy: no-referrer`, `noindex`). Token v query stringu route odmítne (400).
- **Ověření:** middleware pustí bez session cookie jen `GET`/`HEAD` na `/api/invoices/:id/pdf` s hlavičkou `Bearer mpdf1.…`; route token ověří a firmu pak určuje jen token, ne cookie. Neplatný, cizí nebo prošlý token vrací 403, doklad jiné firmy 404. Bez tokenu funguje stažení jako dřív přes přihlášenou session.
- **Velikost:** PDF se posílá jako stream po blocích (`src/lib/pdf/stream-buffer.ts`, bez `Content-Length`), takže se na něj nevztahuje limit 4,5 MB nestreamovaných odpovědí Vercel Functions; i PDF, které se nevejde do odpovědi MCP, jde přes `download` stáhnout.

Záloha je v PDF „vyúčtovaná“, právě když k ní existuje vystavená vyúčtovací faktura (`effectiveQuoteStatus`, stejně jako detail).

### Přijaté faktury přes MCP

Nástroje jsou v `src/lib/mcp/received-invoices.ts`. Zod schémata tvoří `inputSchema` i validaci, neznámý argument je chyba. Zápis jde přes `domain/purchases.ts`, stejně jako `/api/purchases`: uzávěrka období, číselná řada, kurz ČNB, limit hotovosti a audit platí v obou cestách.

- **Bez konceptu:** přijatý doklad vzniká rovnou aktivní s číslem z řady (`PF-…`); oprava je storno v aplikaci.
- **Dodavatel:** `contactId`, nebo `supplierName` a další pole `supplier*`. České `supplierIco` bez názvu se načte z ARES. Zahraniční dodavatel IČO nepotřebuje. Do adresáře se ukládá jen se `saveContact: true`.
- **DPH:** `vatMode` (`standard` / `reverse_charge` / `non_vat`), nebo přesný `vatRegime`. U českého dodavatele je výchozí `standard`, u zahraničního je jedno z těchto polí povinné.
  - Jen `vatMode`: `standard` → `domestic`, `non_vat` → `non_vat`, `reverse_charge` → podle země `domestic_rc_92a` (ČR), `eu_service_rc` (jiný stát EU), nebo `third_country_service` (mimo EU).
  - Jen `vatRegime`: `vatMode` se odvodí z něj (`domestic` → `standard`, `domestic_rc_92a` a `eu_service_rc` → `reverse_charge`, ostatní → `non_vat`).
  - Obojí: musí se shodovat. U `third_country_service`, `eu_goods_exempt` a `export_goods_exempt` je povolený i `reverse_charge`.
  - Režim musí vždy odpovídat zemi: `domestic_rc_92a` jen ČR (nebo dodavatel s českým DIČ), `eu_*` jen jiný stát EU, `third_country_service` a `export_goods_exempt` jen mimo EU.
  - Země je `supplierCountry`, jinak země ze zahraničního VAT ID z EU, jinak země kontaktu, jinak ČR. DPH na dokladu je u přenesení 0, samovyměření aplikace nepočítá.
- **Rozsah částek:** cena, celkem i úhrada nejvýše 10 mld. v měně dokladu. Doména navíc odmítne kombinaci ceny, množství a kurzu, kterou nelze spočítat přesně na haléře.
- **Historická úhrada:** uhrazená částka bez řádku v `payments` (např. z importu) je v `get_received_invoice` jako položka `historical: true` s `paymentId: null`. Čtení nic nezapisuje.
- **Opakování úhrady:** `idempotencyKey` v `record_received_payment` je jedinečný v rámci firmy. Shodné opakování vrátí původní výsledek, jiný obsah se stejným klíčem je konflikt. Klíč je otisk v primárním klíči auditní události `payment_recorded` (`document_audit_events`), zapsané ve stejné transakci jako platba. Bez klíče je každé volání nová úhrada.
- **Kontrola částky:** volitelné `total` musí sedět se součtem položek a DPH, jinak se nic nezapíše.
- **Duplicita:** stejné `externalNumber` od stejného dodavatele (kontakt, IČO, DIČ, nebo název) je chyba s ID existujícího dokladu. Stornované doklady se nepočítají. Kontrola platí jen pro MCP, webový formulář ji nemá.
- **PDF:** `attachment: { filename, contentBase64, mimeType? }`, jen `application/pdf`, nejvýše 2 MB. Kontroluje se hlavička `%PDF-x.y`, `/Root` a závěr `startxref … %%EOF`, takže useknutý soubor neprojde. Celý požadavek má nejvýše 4 MB (`413`), počítáno ze skutečně přijatých bajtů před parsováním JSON. Ukládá se do `document_attachments` (`owner_type = purchase`) ve stejné transakci jako doklad.

API klíče nemají scopes a vidí všechny nástroje. Rozdělení na čtení a zápis je v `src/lib/oauth-mcp.ts` (`MCP_READ_TOOLS`, `MCP_WRITE_TOOLS`). Důsledek: každý existující firemní API klíč dostane i nové zápisové nástroje (`update_invoice_draft`, `create_contact`, `update_contact`) bez nového vydání, včetně klíče vydaného kvůli bankovnímu příjmu (`/api/bank/inbound` používá stejný typ klíče). Oddělení klíčů pro bankovní příjem od zapisovacích MCP klíčů (nebo scopes u API klíčů) je doporučený navazující krok.

## 6. Doménová pravidla a ověřování

IČO se validuje modulo 11; český IBAN modulo 97. Doména podporuje DPH 21/12/0 %, neplátce i přenesenou povinnost, ceny bez/s DPH, slevu a zaokrouhlení. PDF a náhled používají SPAYD QR; účetní výstupy zahrnují ISDOC, CSV a Pohoda XML.

Aplikace záměrně **negeneruje daňová přiznání, kontrolní ani souhrnná hlášení**. DPH na dokladech a účetní podklady jsou součástí fakturace.

`pnpm lint`, `pnpm typecheck` a `pnpm test` běží v GitHub Actions bez secrets. Dva PostgreSQL integrační testy a jeden MCP integrační test se bez `DATABASE_URL` přeskočí; testy banky a přijatých faktur vyžadují i shodnou `BANK_TEST_DATABASE_URL` na localhost `/manymi_bank_test`; ostatní testy běží. Build není součástí CI. Nasazování produkce a preview popisuje [`README.md`](../README.md#nasazování-a-ci).
