# Stav nálezů z production-readiness review (2026-11-30)

Zdroj: `PROD-READINESS-2026-11-30.md` (46 nálezů). Stav k 30. 11. 2026, necommitnuto.
**Opraveno** = změna v kódu s testy (pokud jde o čistou logiku); DB-závislé cesty ověřeny jen
typecheckem a ručním smoke testem proti lokální Postgres, ne v produkci.

## Opraveno

| ID | Co se změnilo |
|---|---|
| E01 | MCP `create_invoice` bez/neznámé `action` → koncept / chyba, nikdy nevystaví. |
| E03, N01 | Sdílený alokátor `src/lib/domain/numbering.ts`: řada musí sedět na firmu + typ + rok, deterministický výběr výchozí řady, chybějící rok se založí, atomické `UPDATE … RETURNING` v transakci dokladu. Použito ve webu, akcích, MCP i pravidelných fakturách. |
| E04 (část), N10 (část) | Hlavička + položky + číslo + sklad v jedné transakci (web POST, PATCH, převody, MCP, pravidelné faktury, platby, banka, hromadné úhrady). **Chybí idempotency klíče** (vyžaduje schéma). |
| E05 | MCP `record_payment`: kladná částka, ne nad zbytek, reálné datum ne v budoucnu, enum metody, kontrola měny. |
| E07, N06 | Clerk zcela odstraněn → Better Auth v EU DB; nepřihlášený `/` → 307 na `/sign-in`, API → 401. |
| E09 | `todayIso()` počítá v Europe/Prague. |
| E17 (část) | MCP odmítá neplatné `limit`/`status`/vstupy `create_invoice`. |
| E22, N03 | `src/lib/permissions.ts`: nastavení, řady, bankovní účty, API klíče, pozvánky a import do existující firmy jen pro vlastníka; pozvánky jen se známou rolí, přijetí atomické a jednorázové, platnost 14 dní; UI skrývá akce vlastníka. |
| E24 (část) | `nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy`, `Permissions-Policy`, CSP (`frame-ancestors`, `base-uri`, `object-src`, `form-action`). Bez plné script CSP a bez HSTS `includeSubDomains`. |
| E25, N08 (část) | Ověření, že odkazované ID patří aktivní firmě: faktury (kontakt, účet, řada, související doklad, položka ceníku), nákupy, šablony, pravidelné faktury, banka. |
| E28 | `vercel.json` → `regions: ["fra1"]`. |
| N02 | Párování banky: směr, měna, stav, způsobilost dokladu, strop = zbytek; auto-párování s paritou měny; mazání spárovaného pohybu odmítnuto, nová akce `unpair`. |
| N04 | Smazání platby jen pokud je alokovaná k dokladu z URL; přepočet všech dotčených dokladů a uvolnění bankovního pohybu v jedné transakci. |
| N09 | Middleware odmítá zápisové `/api/*` požadavky z cizího originu (mimo `/api/auth`, `/api/mcp`). |
| N12 | drizzle-orm 0.45.4, zod 4.6.7, postcss ≥ 8.5.33 (override). Zbývají jen dev nástroje (vitest/tinypool/esbuild přes volitelné peer závislosti better-auth). |
| N13 | Bez PDF se faktura neodešle (web i pravidelné faktury), log odpovídá výsledku; testovací e-mail jen na vlastní / firemní adresu. |
| N14 | Plátce DPH z ARES jen při aktivní registraci k DPH, ne podle samotného DIČ. |
| N15 | `/api/health` nesahá na DB a nevrací konfiguraci. |
| §5 avatar | Odstraněna synchronizace avataru z Google URL (SSRF). |

## Otevřené — vyžadují rozhodnutí, migrace schématu nebo větší přestavbu

| ID | Proč ne teď |
|---|---|
| E02, E21 | Rozsahy (scopes), expirace, audit a rate-limit API klíčů — nové sloupce + UI. |
| E06, N05, E10, E29, E08, E13, E11, E12 | Neměnnost vydaných dokladů, opravné doklady, DUZP, režimy DPH (identifikovaná osoba, EU B2B), CZK DPH a datované kurzy ČNB — daňová doménová přestavba (ticket 5 v reportu). |
| E04 (zbytek) | Idempotency klíče pro MCP a platby — nový sloupec/tabulka. |
| E14, E15, E16, E18, E19, E20 | Přestavba MCP (transport dle spec, output schema, stránkování, nové nástroje, PDF granty). |
| E23 | Izolovaná testovací DB v CI, mock ARES. |
| E26 | Redakce chybových hlášek (import, MCP). |
| E27 | Verzované migrace místo bootstrap DDL. |
| N07 | Git-backed deploy / promotion z CI. |
| N11 | Ověřená obnova ze záloh, RPO/RTO (viz `docs/legal/README.md`). |
| N16, N17 | Stránkování a agregace v DB, streamované uploady; přístupnost v CI. |

Navržená DB omezení od agentů (neaplikováno): partial unique index na výchozí řadu
`(company_id, doc_type, year) WHERE is_default`, `CHECK (next_number >= 1)`, unique
`bank_transactions(payment_id) WHERE payment_id IS NOT NULL`, `CHECK amount_minor > 0` u plateb a alokací,
unique `payment_allocations(payment_id, invoice_id)`, kompozitní tenant FK `(company_id, …)`.
