# Postup při bezpečnostním incidentu (porušení zabezpečení osobních údajů)

Platí pro Manymi (sivak.ai s.r.o.). Lhůty: **uživatelům (správcům) do 48 h** od zjištění (DPA čl. 5),
**ÚOOÚ do 72 h** u údajů, kde jsme správcem (čl. 33 GDPR).

1. **Zastavit únik** — zneplatnit kompromitované klíče (Vercel/Supabase/Cloudflare tokeny, `BETTER_AUTH_SECRET`
   → odhlásí všechny uživatele, API klíče firem v DB), případně dočasně vypnout dotčenou funkci.
2. **Zajistit stopy** — exportovat logy Vercel a Supabase, poznamenat čas zjištění a kdo incident zjistil.
3. **Posoudit** — jaká data (účty / data firem), kolik firem a osob, pravděpodobné riziko pro práva osob.
4. **Oznámit uživatelům (správcům)** — e-mail vlastníkům dotčených firem do 48 h: co se stalo, jaká data,
   pravděpodobné důsledky, přijatá opatření, kontakt. Chybějící informace doplňovat průběžně.
5. **Oznámit ÚOOÚ** (jen pro údaje, kde jsme správcem — účty uživatelů) do 72 h přes
   formulář na uoou.gov.cz, pokud nelze vyloučit riziko pro práva osob. Při vysokém riziku informovat i dotčené osoby.
6. **Zaznamenat** — každý incident (i neohlašovaný) do evidence incidentů: datum, popis, dopad, opatření, rozhodnutí o ohlášení.
7. **Poučit se** — opravit příčinu, doplnit test, aktualizovat TOMs v DPA, pokud se změnily.

Evidence incidentů: vést v interním dokumentu (datum · popis · dotčená data · oznámeno komu a kdy · opatření).
