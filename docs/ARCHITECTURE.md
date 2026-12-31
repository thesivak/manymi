# Manymi — Clean-Room architektura

Technický přehled současné implementace české fakturace. Design systém je v [`design/DESIGN.md`](../design/DESIGN.md); historický průzkum a funkční specifikace v ostatních souborech `docs/` nejsou inventářem implementovaných funkcí.

## 1. Stack a autentizace

- **Next.js 15 (App Router), React 19, TypeScript**, Tailwind CSS 4 a komponenty Radix UI.
- **Better Auth** (`better-auth`) spravuje identity a sessions přímo v naší EU databázi (tabulky `auth_users`, `auth_sessions`, `auth_accounts`, `auth_verifications`, `auth_rate_limits`). Konfigurace je v `src/lib/better-auth.ts` (e-mail + heslo s povinným ověřením e-mailu, volitelně Google, rate limiting v DB, telemetrie vypnutá), handler na `/api/auth/[...all]`. Stránky: `/sign-in`, `/sign-up`, `/zapomenute-heslo`, `/nove-heslo`, `/souhlas`, `/ucet`.
- `src/middleware.ts` dělá optimistickou kontrolu session cookie (`manymi.session_token`) a CSRF kontrolu originu u zápisových `/api/*` požadavků. Veřejné cesty jsou v jednom seznamu `PUBLIC_PATHS` (přihlášení, právní stránky, `/api/auth`, `/api/health`, `/api/mcp`); MCP má vlastní Bearer autentizaci. Bez cookie projde i `GET /api/invoices/:id/pdf?token=…` (podepsaný odkaz z `get_invoice_pdf`), token ověřuje route. Veřejnou adresu MCP `/mcp` middleware interně přepisuje (rewrite, ne redirect) na `/api/mcp`, ještě před kontrolou přihlášení.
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
| Finance | `/finance`: banka (CSV import, automatické i ruční párování), pokladna a úhrady. |
| Kontakty | `/kontakty`: adresář, obrat, historie e-mailů; `/api/ares/[ico]` ověřuje IČO a načítá ARES. |
| Nastavení | `/nastaveni`: firma, účty, číselné řady, export/import, firmy a pozvánky, MCP & API. `?tab=` přijímá `company`, `bank`, `sequences`, `export`, `companies`, `mcp`. |
| MCP | `/mcp` (rewrite na `/api/mcp`): firemní JSON-RPC rozhraní se šestnácti nástroji (viz níže). |

### API inventář

- `/api/invoices`, `/api/invoices/bulk`, `/api/invoices/[id]` a podcesty `actions`, `payments`, `attachments`, `pdf`, `isdoc`: doklady, převody, hromadné akce, úhrady a exporty.
- `/api/recurring`, `/api/templates`: pravidelné předpisy a šablony.
- `/api/purchases`, `/api/inbox`: náklady a zpracování příchozích souborů.
- `/api/catalog`, `/api/bank`, `/api/cash`: ceník/sklad, bankovní pohyby a pokladna.
- `/api/contacts`, `/api/contacts/[id]`, `/api/ares/[ico]`, `/api/cnb`: kontakty a veřejné registry/kurzy přes server.
- `/api/settings`, `/api/settings/invitations`, `/api/settings/api-keys`, `/api/companies`, `/api/companies/switch`: firemní nastavení, členství a klíče.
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
| `invoice_items` | Řádky dokladu, množství, ceny a DPH. |
| `document_attachments` | Přílohy faktur/nákupů s obsahem v Base64. |
| `invoice_templates` | Šablony dokladů a položek. |
| `recurring_invoices` | Opakované předpisy, intervaly, ukončení a volby odeslání. |
| `email_logs` | Historie odesílání a obsah e-mailů. |
| `purchases` | Přijaté faktury/účtenky, dodavatelský snapshot, položky JSON a úhrada. |
| `inbox_items` | Nahrané soubory, vytěžené údaje a stav zpracování. |
| `catalog_items` | Ceník, SKU/EAN, cena a skladové nastavení. |
| `stock_movements` | Příjmy/výdeje množství a vazba na zdrojový doklad. |
| `payments` | Samostatné platby. |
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
| `get_invoice` | Detail podle ID/čísla, položky (s `index` pro `update_invoice_draft`), úhrady a cesta k PDF. |
| `get_invoice_pdf` | PDF dokladu podle `id` nebo `number` jako vložený zdroj (`application/pdf`, base64) + metadata s podepsaným odkazem `downloadUrl` (15 min); celá odpověď nejvýše 4 MB, větší PDF jen odkazem. |
| `create_invoice` | Koncept nebo vystavení, odběratel z adresáře (`contactId`) nebo ARES, měna a bankovní účet (výslovně, jinak výchozí odběratele), výpočet DPH a QR. |
| `update_invoice_draft` | Úprava konceptu: měna (nový kurz ČNB), bankovní účet, VS/KS/SS, číslo objednávky, poznámky, splatnost, sleva, QR a popis / množství / jednotka / cena položek. Vystavené a stornované doklady odmítne. |
| `list_bank_accounts` | Bankovní účty firmy (id, číslo, IBAN, SWIFT, měna, výchozí) pro `bankAccount`. |
| `record_payment` | Plná nebo částečná úhrada vystavené faktury. |
| `list_contacts` | Firemní kontakty s hledáním, výchozí splatností, měnou a účtem. |
| `create_contact` | Nový odběratel (ARES podle IČO), včetně výchozí měny a výchozího účtu firmy; duplicitní IČO / DIČ odmítne. |
| `update_contact` | Úprava odběratele včetně výchozí měny a účtu (`null` je vymaže). |
| `lookup_ares` | Validace IČO a načtení veřejných údajů ARES. |
| `list_received_invoices` | Přijaté faktury: filtr stavu úhrady, dodavatele, vystavení a splatnosti, stránkování (`limit`, `offset`). |
| `get_received_invoice` | Detail přijaté faktury: položky, DPH, kurz, úhrady a metadata příloh (bez obsahu). |
| `create_received_invoice` | Zápis přijaté faktury včetně zahraničního dodavatele, cizí měny, přenesení daňové povinnosti a PDF. |
| `record_received_payment` | Plná nebo částečná úhrada přijaté faktury. |

**Měny v odpovědích:** pole bez přípony (`subtotal`, `vatTotal`, `total`, `paid`, `remaining`, `unitPrice`, …) jsou v měně dokladu (`currency`). Pole s příponou `Czk` jsou tytéž částky přepočtené do Kč uloženým kurzem dokladu (`resolveStoredCzkMinor`); u CZK dokladů jsou shodná, u cizí měny bez platného kurzu 0.

**Výchozí měna a účet odběratele:** kontakt má volitelné `default_currency` (ISO 4217) a `default_bank_account_id` (účet firmy, `ON DELETE SET NULL`; delta migrace 31, nové sloupce nullable, bez nové tabulky). Validace je společná pro web (`/api/contacts`) i MCP (`src/lib/domain/contact-defaults.ts`): účet musí patřit firmě a je-li zadaná i měna, musí být v ní. Pořadí pro doklad sdílí editor, stránka nové faktury i MCP (`src/lib/domain/bank-account-choice.ts`):

- **Měna:** výslovná hodnota na dokladu > výchozí měna odběratele > výchozí měna firmy (web) / CZK (MCP).
- **Účet:** výslovný účet na dokladu > výchozí účet odběratele, pokud je v měně dokladu > účet firmy v měně dokladu (jen cizí měna) > výchozí účet firmy.
- **Editor:** výběr odběratele předvyplní jeho měnu a účet, dokud je uživatel na dokladu ručně nezměnil. U uloženého konceptu, šablony a vyúčtování zálohy se hodnoty nepřepisují a navázaný doklad měnu nemění. Ruční změna měny vybere účet znovu podle pravidla výše, pokud účet nebyl zvolen ručně.
- **MCP:** `create_invoice` najde odběratele podle `contactId`, jinak podle jednoznačné shody IČO a pak DIČ, a doklad na něj naváže (výchozí splatnost a sleva odběratele platí také). `update_invoice_draft` s `currency` načte kurz ČNB k DUZP znovu (CZK = 1:1), ceny položek nechá číselně stejné a bez `bankAccount` vybere účet znovu. Navázaný doklad (záloha, původní doklad) měnu změnit nesmí.

**Bankovní účet dokladu:** `bankAccount` v `create_invoice` a `update_invoice_draft` je id účtu, číslo účtu (s kódem banky, bez něj jen pokud je jednoznačné; úvodní nuly nevadí) nebo IBAN (mezery nevadí). Hledá se jen mezi účty firmy API klíče (`src/lib/mcp/bank-accounts.ts`); cizí, neexistující nebo nejednoznačný účet je chyba a nic se neuloží. Bez `bankAccount` platí pořadí výše; mezi více účty v měně dokladu má přednost výchozí účet, pak účet ve stejné bance jako výchozí účet firmy, pak nejstarší. Odpověď nese `bankAccount` a `bankAccountSelection` (`explicit` / `contact` / `currency` / `default` / `none`), `create_invoice` navíc `contactId` a `currencySource` (`explicit` / `contact` / `default`). Snímek účtu (číslo, IBAN, SWIFT) a QR skládá doména stejně jako při výběru účtu v editoru.

**Úprava konceptu:** `update_invoice_draft` (`src/lib/mcp/invoice-draft.ts`) volá `updateOrIssueDraft` s `action: "update"`, tedy stejnou funkci jako uložení konceptu v aplikaci (`PATCH /api/invoices/:id`). Mění jen zadaná pole; položky se upravují podle `index` a ostatní jejich vlastnosti (sazba, typ ceny, ceník, kategorie DPH) zůstávají. Součty, DPH, přepočet do Kč, slevu a QR (SPAYD / SEPA QR) přepočítá doména, včetně optimistické kontroly souběžné změny. Validace odpovídá editoru: VS do 10 číslic, KS do 4, SS do 10, nenulové množství, splatnost nejdříve v den vystavení. Úprava konceptu se v aplikaci do auditu nezapisuje (audit nese vystavení a další události), MCP to drží stejně.

**PDF:** `get_invoice_pdf`, stažení z UI (`/api/invoices/[id]/pdf`) i příloha e-mailu používají jediný loader `buildStoredInvoicePdf` v `src/lib/pdf/invoice-pdf-loader.ts`, takže PDF je všude stejné. Koncept se vrací jako v aplikaci s vodotiskem KONCEPT, storno s vodotiskem STORNOVÁNO; metadata nesou uložený `status`. Rozpočet `MAX_MCP_RESPONSE_BYTES` (4 000 000 B) hlídá celou serializovanou JSON-RPC odpověď včetně base64 a obálky, aby zůstala s rezervou pod limitem Vercelu 4,5 MB; jinak nástroj vrátí jen metadata s odkazem ke stažení (`pdfEmbedded: false`). Odkaz `downloadUrl` vede na `/api/invoices/:id/pdf?download=1&token=…`; token (`src/lib/invoice-pdf-link.ts`) nese firmu, doklad a vypršení za 15 minut a je podepsaný HMAC-SHA256 klíčem odvozeným z `BETTER_AUTH_SECRET`. Middleware takový požadavek pustí bez session cookie a route ho ověří; firmu pak určuje jen token, ne cookie. Neplatný, cizí nebo prošlý token vrací 403. Záloha je v PDF „vyúčtovaná“, právě když k ní existuje vystavená vyúčtovací faktura (`effectiveQuoteStatus`, stejně jako detail).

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

API klíče nemají scopes a vidí všechny nástroje. Rozdělení na čtení a zápis je v `src/lib/oauth-mcp.ts` (`MCP_READ_TOOLS`, `MCP_WRITE_TOOLS`).

## 6. Doménová pravidla a ověřování

IČO se validuje modulo 11; český IBAN modulo 97. Doména podporuje DPH 21/12/0 %, neplátce i přenesenou povinnost, ceny bez/s DPH, slevu a zaokrouhlení. PDF a náhled používají SPAYD QR; účetní výstupy zahrnují ISDOC, CSV a Pohoda XML.

Aplikace záměrně **negeneruje daňová přiznání, kontrolní ani souhrnná hlášení**. DPH na dokladech a účetní podklady jsou součástí fakturace.

`pnpm lint`, `pnpm typecheck` a `pnpm test` běží v GitHub Actions bez secrets. Dva PostgreSQL integrační testy a jeden MCP integrační test se bez `DATABASE_URL` přeskočí; testy banky a přijatých faktur vyžadují i shodnou `BANK_TEST_DATABASE_URL` na localhost `/manymi_bank_test`; ostatní testy běží. Build není součástí CI. Nasazování produkce a preview popisuje [`README.md`](../README.md#nasazování-a-ci).
