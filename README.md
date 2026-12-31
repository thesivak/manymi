# Manymi — minimalistická česká online fakturace (Clean-Room)

Plnohodnotná clean-room online fakturační aplikace pro české OSVČ a malé firmy postavená ve stylu švýcarského editoriálního minimalismu ([`design/DESIGN.md`](./design/DESIGN.md)) s paritou klíčových modulů iDokladu (vyjma generování daňového přiznání).

## Moduly a funkce

- **Přehled (`/`)** — typografický souhrn měsíce, 4 KPI s proporčními měřidly, SVG graf měsíční fakturace, bilance příjmů vs. nákladů, neuhrazené pohledávky a závazky, poslední doklady.
- **Prodej (`/faktury`)** — Vydané faktury, Zálohové faktury, Daňové doklady k platbě, Dobropisy, Cenové nabídky, Prodejky, Pravidelné faktury (vzory; splatné se vystaví tlačítkem „Vystavit k dnešku“, automatické spouštění zatím není) a Šablony.
  - Editor se zadáváním cen **Bez DPH i S DPH** (§ 37 ZDPH), **cizími měnami + živým kurzem ČNB**, jazykem tisku **CZ / EN**, výběrem z ceníku, slevou %, zaokrouhlením, přílohami (5 × 2 MB), **reálným SPAYD QR kódem**, **vektorovým A4 PDF**, **ISDOC 6.0.2 XML**, **Pohoda XML**, **CSV**, odesíláním e-mailem & upomínkami, hromadnými akcemi a převody dokladů (`Nabídka → Faktura`, `Záloha → Vyúčtovací faktura / Daňový doklad`, `Faktura → Dobropis`, `Kopie`).
- **Nákup (`/nakup`)** — Přijaté faktury (s ARES dodavatele a evidencí úhrad), Účtenky a **Inbox** (nahrání ISDOC XML / souboru s vytěžením IČO, VS, částky, dat a převodem na náklad).
- **Ceník (`/cenik`)** — Položky ceníku (SKU, EAN, cena, DPH), Skladové pohyby (ruční i automatický výdej při vystavení faktury) a Přehled prodeje po položkách.
- **Finance (`/finance`)** — Bankovní pohyby s **importem CSV výpisu**, automatickým párováním faktur a záloh podle VS, částky a účtu protistrany, návrhy k ručnímu výběru a historií akcí. Volitelný [Gmail bridge pro oznámení České spořitelny](docs/bank-payments.md), více účtů a měn odděleně pro každou firmu. **Pokladna** (PPD / VPD se zůstatkem) a centrální přehled všech úhrad.
- **Členění DPH** — Kódy jako v iDokladu (14 prodej, 17 nákup) na položkách dokladů, výchozí podle daňového režimu, pro export do POHODY a CSV. Neplátci se nezobrazuje, viz [`docs/vat-classification.md`](docs/vat-classification.md).
- **Kontakty (`/kontakty`)** — Adresář odběratelů s živým MFČR ARES (validace IČO mod 11), přehled obratu a **Historie e-mailů**.
- **EET 2.0** — Od 1. 1. 2027 příznak „podléhá EET“ u úhrad, upozornění a přehled s CSV (Finance → EET). Manymi tržby do EET **neodesílá**, viz [`docs/eet.md`](docs/eet.md).
- **Nastavení (`/nastaveni`)** — Firma a fakturace, Bankovní účty (automatický ISO 13616 IBAN), Číselné řady, Export & import (Pohoda XML, CSV, import kontaktů), Uživatelé & pozvánky pro účetní + multi-company přepínač, **MCP & API**.
- **Vestavěný MCP server (`https://app.manymi.cz/mcp`)** — Streamable HTTP JSON-RPC 2.0 endpoint chráněný firemními Bearer API klíči (SHA-256 hash) se 16 nástroji pro AI agenty (vydané i přijaté faktury, úprava konceptů, odběratelé s výchozí měnou a účtem, bankovní účty, PDF s odkazem ke stažení).

> Poznámka: Aplikace záměrně **negeneruje daňová přiznání** (ani daň z příjmů FO ani přiznání k DPH).

## Stack & spuštění

- **Next.js 15 (App Router) + React 19 + TypeScript**
- **Better Auth** pro přihlašování (účty a sessions v EU databázi, volitelně Google)
- **Supabase PostgreSQL + Drizzle ORM (`postgres`)**
- **`pdfkit` + `qrcode` + Vitest**

```bash
cp .env.example .env.local   # doplňte Supabase, BETTER_AUTH_* a Cloudflare klíče
pnpm install
pnpm dev                     # vývoj na http://localhost:3000
pnpm test                    # unit, integrační, ARES, Supabase, PDF a MCP testy
pnpm build && pnpm start     # produkční build a spuštění
```

## Domény, landing page a waitlist

- **manymi.cz:** landing page s ceníkem (`src/app/(site)/site`; middleware přepisuje `/` na `/site`), waitlist (`/waitlist`) a právní stránky. Ostatní cesty se přesměrují (308) na aplikaci, `/api/*` zůstává dostupné kvůli existujícím MCP klientům.
- **app.manymi.cz:** samotná aplikace. Lokálně a na Vercel preview běží aplikace na `/` a landing page na `/site`.
- **Uzavřená beta:** přihlášky z waitlistu se ukládají do tabulky `waitlist_entries` a upozornění chodí na `podpora@manymi.cz`. Pozvání: **Superadmin → Waitlist** (`/admin`, jen pro superadmina mirek@sivak.ai, napevno v `src/lib/superadmin-config.ts`). Pošle e-mail s odkazem na registraci a pozvaný smí rovnou do aplikace, bez úpravy `ALLOWED_EMAILS`.

## AI asistenti (MCP)

- **MCP server:** `https://app.manymi.cz/mcp` (Streamable HTTP, 16 nástrojů). Middleware ho interně přepisuje (rewrite, ne redirect) na route handler `/api/mcp`, který zůstává dostupný pro stávající klienty.
- **Přístup jen přes API klíč:** firemní klíč `mnm_live_…` (Nastavení → MCP & API) v hlavičce `Authorization: Bearer …`.
  - OAuth na MCP záměrně neinzerujeme: žádné `/.well-known/oauth-protected-resource` ani `/.well-known/oauth-authorization-server` a 401 nese jen `WWW-Authenticate: Bearer realm="Manymi MCP"` bez `resource_metadata`. Codex ani mcp-remote proto nespouští OAuth s callbackem na localhost (na serveru bez prohlížeče selže).
  - Přihlašování do webové aplikace (Better Auth pod `/api/auth`) se nemění.
- **Codex** (`~/.codex/config.toml`):

  ```toml
  [mcp_servers.manymi]
  url = "https://app.manymi.cz/mcp"
  bearer_token_env_var = "MANYMI_API_KEY"
  ```

- **Claude Code:** `claude mcp add --transport http manymi https://app.manymi.cz/mcp --header "Authorization: Bearer $MANYMI_API_KEY"`
- **Obecně přes mcp-remote** (Claude Desktop apod.):

  ```json
  {
    "mcpServers": {
      "manymi": {
        "command": "npx",
        "args": ["-y", "mcp-remote", "https://app.manymi.cz/mcp", "--header", "Authorization:${AUTH_HEADER}"],
        "env": { "AUTH_HEADER": "Bearer mnm_live_..." }
      }
    }
  }
  ```

- **Vydané doklady:** `create_invoice` přijímá volitelně `contactId`, `currency`, `language` (`cs` / `en`, jazyk PDF; výchozí jazyk odběratele, jinak čeština) a `bankAccount` (id, číslo účtu nebo IBAN z `list_bank_accounts`). Bez nich převezme výchozí měnu odběratele (jinak měnu jeho účtu, jinak měnu firmy) a jeho účet; účet se vybírá v pořadí výslovný účet > výchozí účet odběratele (i v jiné měně, pak s varováním) > účet firmy v měně dokladu > výchozí účet firmy. IČO / DIČ v rozporu s kontaktem i víc kontaktů se stejným IČO bez rozlišení je chyba (zadejte `contactId`); měna musí být CZK nebo z kurzovního lístku ČNB. `update_invoice_draft` upraví jen koncept (měna, jazyk, účet, symboly, poznámky, splatnost, sleva, popis / množství / cena položek podle `id`) se stejným přepočtem kurzu, součtů a QR jako aplikace; výslovně zvolený účet po změně měny zůstává, kurz se při úpravě bez změny měny a DUZP nemění, úprava textů, účtu nebo symbolů nemění částky ani položky, záporné množství nebo cena jsou jen na dobropisu, každá změna jde do auditu (`draft_updated`, s ID API klíče). Vystavený doklad odmítne.
- **Odběratelé:** `create_contact` a `update_contact` nastaví i výchozí měnu (`defaultCurrency`) a účet, na který odběratel platí (`defaultBankAccount`), a jazyk dokladů (`language`), např. Zapfloor → EUR, 2217426263/0800, en. Totéž jde v aplikaci v Kontaktech; nová faktura hodnoty po výběru odběratele předvyplní a na faktuře je lze ručně změnit. `get_invoice_pdf` vrací PDF jako vložený zdroj (base64) a `download` pro stažení bez přihlášení po dobu 15 minut: `GET download.url` s hlavičkou z `download.headers` (hotový příkaz v `download.curl`), pro prohlížeč `download.browserUrl`. Token není v URL, aby neskončil v logách; stažení je streamované, takže projde i PDF nad limitem odpovědi MCP. Stávající API klíče mají nové zápisové nástroje hned (klíče nemají scopes).
- **Přijaté faktury:** `list_received_invoices`, `get_received_invoice`, `create_received_invoice` (i zahraniční dodavatel bez IČO, cizí měna, přenesení daňové povinnosti a PDF do 2 MB) a `record_received_payment`. Stávající API klíče je mají hned, klíč není potřeba generovat znovu. Parametry popisuje [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md#5-mcp).
- Snippety v Nastavení se skládají v `src/lib/mcp/connect.ts`.

## Nasazování a CI

Produkce na **manymi.cz** se nasazuje pouze po sloučení Pull Requestu do `main`. Do `main` se neposílají přímé pushe; změny procházejí PR. Feature a fix větve dostávají Vercel preview deploymenty pro kontrolu před sloučením.

GitHub Actions pro PR do `main` a pushe do `main` spouští `pnpm lint`, `pnpm typecheck` a `pnpm test`. Kontroly nepotřebují GitHub secrets; tři databázové integrační testy se bez `DATABASE_URL` přeskočí. Lokálně lze stejné příkazy spustit po `pnpm install --frozen-lockfile`.

## Právní dokumenty a data v EU

Provozovatel: sivak.ai s.r.o. Obchodní podmínky, zásady ochrany osobních údajů, zpracovatelská smlouva (DPA) a seznam subdodavatelů jsou veřejné stránky `/podminky`, `/ochrana-osobnich-udaju`, `/zpracovatelska-smlouva`, `/subdodavatele` a `/pravni-informace`. Údaje provozovatele, verze dokumentů a seznam subdodavatelů jsou v [`src/lib/legal/config.ts`](./src/lib/legal/config.ts). Databáze (Supabase, Frankfurt) i serverové funkce (Vercel `fra1`, viz `vercel.json`) běží v EU. Kroky mimo kód (DPA s dodavateli, převod uživatelů z Clerk, zálohy) jsou v [`docs/legal/README.md`](./docs/legal/README.md).
