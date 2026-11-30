# Právní připravenost Manymi — co je v kódu a co udělat mimo něj

Provozovatel: **sivak.ai s.r.o.**, IČO 23010282, Václavské náměstí 2132/47, 110 00 Praha 1,
C 98925 vedená u Krajského soudu v Ostravě (ověřeno v ARES 30. 11. 2026). Neplátce DPH.
Živnost „poskytování software, poradenství v oblasti IT, zpracování dat, hostingové a související
činnosti a webové portály“ je zapsaná.

> Dokumenty jsou připravené jako kvalitní podklad, ne jako právní rada. Před spuštěním pro
> veřejnost je nechte jednorázově zrevidovat advokátem (hlavně omezení odpovědnosti v čl. 11 VOP
> a DPA).

## V kódu (hotovo)

| Co | Kde |
| --- | --- |
| Údaje provozovatele, verze dokumentů, subdodavatelé | `src/lib/legal/config.ts` |
| Obchodní podmínky (B2B, bezúplatně, limit odpovědnosti, změny dle § 1752 OZ) | `/podminky` |
| Zásady ochrany osobních údajů + cookies (jen nezbytné → bez lišty) | `/ochrana-osobnich-udaju` |
| Zpracovatelská smlouva dle čl. 28 GDPR + TOMs | `/zpracovatelska-smlouva` |
| Subdodavatelé a umístění dat | `/subdodavatele` |
| Údaje dle § 435 OZ v patičce všech stránek | `src/components/LegalFooter.tsx` |
| Souhlas při registraci + záznam (verze, čas, IP, UA) | `legal_acceptances`, `src/lib/better-auth.ts` |
| Opětovný souhlas po změně dokumentů / po přihlášení přes Google | `/souhlas`, `(app)/layout.tsx` |
| Export všech dat firmy (ZIP/JSON) a zrušení účtu | `/ucet`, `/api/account*` |
| Přihlašování v EU DB místo Clerk (USA) | `src/lib/better-auth.ts` |
| Serverové funkce ve Frankfurtu | `vercel.json` (`fra1`) |

**Změna dokumentů:** upravte text, zvyšte `LEGAL_DOCUMENTS_VERSION` a `LEGAL_DOCUMENTS_EFFECTIVE_LABEL`
a **nejméně 30 dní předem** pošlete uživatelům e-mail (VOP čl. 14, DPA čl. 6). Po nasazení budou
přihlášení uživatelé vyzváni k novému souhlasu.

## Mimo kód — před spuštěním

### Nasazení přihlašování (náhrada Clerk)
1. Na Vercelu nastavte `BETTER_AUTH_SECRET` (`openssl rand -base64 32`), `BETTER_AUTH_URL=https://app.manymi.cz`
   (nebo aktuální doménu aplikace) a případně `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`
   (Google Cloud Console → OAuth client typu Web, redirect `https://app.manymi.cz/api/auth/callback/google`).
2. Nasaďte a jednou otevřete aplikaci (vytvoří tabulky `auth_*` a `legal_acceptances`, schéma v9).
3. Převeďte stávající uživatele se zachováním ID (členství ve firmách zůstanou):
   `CLERK_SECRET_KEY=sk_live_… DATABASE_URL=… pnpm tsx scripts/migrate-clerk-users.ts --dry-run`, pak bez `--dry-run`.
4. Přihlaste se přes Google (stejný e-mail) nebo „Zapomenuté heslo“; odsouhlaste podmínky.
5. Odstraňte z Vercelu `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`, `RESEND_API_KEY` a smažte
   aplikaci v Clerk dashboardu (tím zmizí identity uložené v USA).
6. Až budete chtít otevřít registraci: `ALLOWED_EMAILS="*"`.

### Smlouvy s dodavateli (DPA)
- [ ] **Supabase** — podepsat DPA (Dashboard → Organization → Legal documents); ověřit region projektu `eu-central-1`.
- [ ] **Vercel** — přijmout DPA (Team Settings → Legal); ověřit, že funkce běží ve `fra1` (Deployment → Functions).
- [ ] **Cloudflare** — DPA je součástí Self-Serve Subscription Agreement; ověřit doménu `manymi.cz` pro Email Sending.
- [ ] **Google** (jen při přihlášení přes Google) — samostatný správce, smlouvu nepotřebujete; vyplnit OAuth consent screen
      s odkazy na `/ochrana-osobnich-udaju` a `/podminky`.

### Provoz a bezpečnost
- [ ] Zřídit schránku **podpora@manymi.cz** (je uvedena ve všech dokumentech) nebo změnit `OPERATOR.supportEmail`.
- [ ] Zapnout MFA na účtech Vercel, Supabase, Cloudflare, GitHub, Google Cloud (slíbeno v příloze DPA).
- [ ] Supabase: ověřit plán a retenci záloh (dokumenty uvádějí max. 30 dní), zvážit PITR, **vyzkoušet obnovu** (audit N11).
- [ ] Vercel: retence runtime logů ≤ 30 dní (slíbeno v zásadách).
- [ ] SPF / DKIM / DMARC pro `manymi.cz` (Cloudflare Email Sending).
- [ ] Vyplnit a udržovat [záznamy o činnostech zpracování](./zaznamy-o-cinnostech-zpracovani.md) (čl. 30 GDPR).
- [ ] Projít [postup při incidentu](./incidenty.md).

### Doporučené
- Pojištění odpovědnosti za škodu z IT služeb / kybernetické pojištění.
- Rešerše a přihláška ochranné známky „Manymi“ (ÚPV / EUIPO).
- iDoklad a Pohoda používat v marketingu jen popisně („import z iDokladu“), ne jako srovnání „parita s …“.
- Placené tarify: doplnit ceník do VOP čl. 5, platební bránu a fakturaci (B2B v EU → přenesení daňové povinnosti).

## Co zůstává mimo EU (vědomě)

- **Cloudflare Email Sending** — e-mail se zpracuje v globální síti Cloudflare jen po dobu doručení
  (Cloudflare pro tuto službu zatím nenabízí EU-only zpracování); trvale se ukládá jen v naší DB.
- **Statické soubory** (JS, CSS, obrázky aplikace) přes globální CDN Vercelu — neobsahují osobní údaje.
- **Mateřské společnosti** Supabase, Vercel a Cloudflare jsou z USA (teoretický přístup podle CLOUD Act);
  kryto DPF / SCC. Plně evropská alternativa by znamenala přechod na EU poskytovatele (např. Scaleway, Hetzner).
- **Profilová fotka z Google** se u uživatelů přihlášených přes Google načítá z `googleusercontent.com`.
