# EET 2.0: upozornění a příznak u úhrad

EET 2.0 platí od **1. 1. 2027**. Manymi tržby do EET **neodesílá**: jen upozorňuje, eviduje rozhodnutí uživatele a umí označené úhrady vypsat. Zaevidovat je musí uživatel mimo Manymi (MOJE eet nebo pokladna).

Výchozí hodnota je odhad podle způsobu úhrady, ne právní posouzení. Odkazy na informace Finanční správy jsou v `EET_LINKS` (`src/lib/domain/eet.ts`).

## Způsob úhrady a výchozí příznak

`method` zůstává hrubý (`bank_transfer` / `cash` / `card`), takže limit hotovosti, párování banky, exporty a PDF se nemění. Okolnost platby je zvlášť v `channel`.

| Volba ve formuláři | `method` | `channel` | Podléhá EET (od 1. 1. 2027) |
| --- | --- | --- | --- |
| Hotově | `cash` | – | ano |
| Kartou na terminálu | `card` | `terminal` | ano |
| Karta bez určení (API, MCP) | `card` | – | ano |
| Kartou online | `card` | `online` | ne |
| Převodem na místě (QR u obsluhy) | `bank_transfer` | `on_site` | ano |
| Bankovní převod | `bank_transfer` | – | ne |

- Pokladní doklad: ano jen u příjmu, který není interním převodem banka ↔ pokladna.
- Příznak jde u každé úhrady změnit. Platbu s datem do 31. 12. 2026 označit nelze.
- Automatické párování banky a hromadné „uhrazeno“ zapisují běžný převod, tedy ne.
- Když uživatel při zápisu úhrady přijme nabídnuté spárování s bankovním pohybem, okolnost i ruční volba EET se přenesou (`pair_manual` s `channel` a `subjectToEet`). Výchozí hodnota i kontrola účinnosti zákona se řídí datem pohybu.

## Kde je příznak uložený

Migrace 38 jen přidává sloupce, všechny nullable: `payments.channel`, `payments.subject_to_eet`, `invoices.payment_channel`, `invoices.subject_to_eet`, `cash_vouchers.subject_to_eet`, `invoice_templates.payment_channel`, `user_preferences.eet_notice_dismissed_at`.

- `NULL` = neposouzeno: starší a importované úhrady i úhrady dodavatelům. Migrace nic zpětně neoznačuje.
- Sloupce na `invoices` používá jen prodejka, protože nemá řádek v `payments`. Koncept drží jen výslovnou volbu, výchozí hodnota se určí při vystavení. Kopie a šablona převezmou okolnost, příznak ne.
- Ruční změna zapíše do auditní stopy `eet_changed`, smazání EET úhrady `eet_payment_removed`.

## Rozhraní

- **Detail dokladu, editor prodejky, pokladna:** volba způsobu, přepínač a upozornění, když úhrada EET podléhá.
- **Finance → EET** (`/finance?tab=eet`): seznam označených úhrad, prodejek a pokladních dokladů s filtrem období a CSV. Stornované doklady zůstávají v seznamu se stavem, protože tržbu může být potřeba opravit i v EET.
- **Přehled:** upozornění, které si uživatel jednou skryje (`DELETE /api/eet/notice`).
- **Nastavení → EET** (`/nastaveni?tab=eet`): vysvětlení a odkazy.
- **REST:** `GET /api/eet?from=&to=&format=csv`, `PATCH /api/eet` s `{ kind, id, subjectToEet }`.
- **MCP:** `record_payment` (`channel`, `subjectToEet`), `create_invoice` pro prodejku (`paymentMethod`, `paymentChannel`, `subjectToEet`), stejná pole vrací i `get_invoice`. Zápis EET úhrady vrací `eetNotice`.

## Co Manymi neumí

- Odeslat tržbu, uložit potvrzení z EET ani označit, že už je zaevidovaná jinde.
- Nastavit firmu jako vyjmutou z evidence; příznak se mění u jednotlivých úhrad.
