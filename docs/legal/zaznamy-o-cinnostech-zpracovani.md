# Záznamy o činnostech zpracování (čl. 30 GDPR) — návrh

Vedené společností sivak.ai s.r.o., IČO 23010282, Václavské náměstí 2132/47, 110 00 Praha 1.
Kontakt: podpora@manymi.cz. Pověřenec pro ochranu osobních údajů: nejmenován (není povinný).
Stav k 1. 12. 2026. Při změně služby nebo subdodavatelů aktualizujte.

## A. sivak.ai s.r.o. jako SPRÁVCE (čl. 30 odst. 1)

| # | Činnost | Účel | Subjekty | Kategorie údajů | Právní základ | Příjemci | Předání mimo EU | Lhůta pro výmaz |
|---|---|---|---|---|---|---|---|---|
| A1 | Uživatelské účty Manymi | Registrace, přihlášení, poskytování služby | Uživatelé (podnikatelé, jejich účetní) | Jméno, e-mail, otisk hesla, Google ID, foto | čl. 6/1/b | Supabase, Vercel | Ne (EU); záruky DPF/SCC pro případný přístup | Po dobu účtu |
| A2 | Bezpečnost přihlášení | Správa sessions, rate limiting, prevence zneužití | Uživatelé | IP, user agent, čas | čl. 6/1/f | Supabase, Vercel | Ne | Do expirace session (≤ 30 dní) |
| A3 | Doklad o souhlasu s podmínkami | Prokázání uzavření smlouvy | Uživatelé | E-mail, verze dokumentů, čas, IP, UA | čl. 6/1/f | Supabase | Ne | 4 roky po zrušení účtu |
| A4 | Provozní e-maily | Ověření e-mailu, reset hesla, oznámení o změnách | Uživatelé | E-mail, jméno | čl. 6/1/b | Cloudflare | Ano — globální síť, DPF/SCC | Neukládá se mimo DB |
| A5 | Podpora | Vyřizování dotazů | Uživatelé | Obsah komunikace, kontakt | čl. 6/1/b, f | Poskytovatel e-mailu (doplnit) | Doplnit | 3 roky |
| A6 | Technické logy | Provoz a diagnostika | Návštěvníci, uživatelé | IP, URL, čas | čl. 6/1/f | Vercel | Ne (fra1); DPF/SCC | ≤ 30 dní |

## B. sivak.ai s.r.o. jako ZPRACOVATEL (čl. 30 odst. 2)

- **Správci:** jednotliví uživatelé / firmy registrované v Manymi (seznam = tabulka `companies` a vlastníci v `company_memberships`).
- **Kategorie zpracování:** hosting a provoz fakturační aplikace — ukládání, zobrazování, generování dokladů
  (PDF, ISDOC, exporty), odesílání e-mailů na pokyn správce, zálohování, export, výmaz.
- **Kategorie subjektů a údajů:** viz DPA čl. 2 (odběratelé, dodavatelé, kontaktní osoby, příjemci e-mailů;
  identifikační, kontaktní, platební údaje, obsah dokladů, příloh a e-mailů).
- **Další zpracovatelé:** Supabase, Inc. (DB, EU Frankfurt), Vercel Inc. (hosting, EU fra1), Cloudflare, Inc. (e-mail).
- **Předání do třetích zemí:** Cloudflare — doručování e-mailů globální sítí; DPF / SCC.
- **Technická a organizační opatření:** viz příloha 1 DPA (`/zpracovatelska-smlouva`).
