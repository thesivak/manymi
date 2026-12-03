# Bank payments: matching and ČS notifications

## Existing implementation and chosen ingestion path

Finance → Banka already supported CSV import, manual pairing and automatic pairing
by VS + currency + near-exact outstanding amount. The settlement layer already
provided row locks, invoice allocations, partial payments and capped allocations
for overpayments. Zálohy are `invoices.doc_type = proforma`; they use the same
payment ledger and derived display statuses as ordinary invoices.

Bank accounts, movements, invoices and payments belong to `company_id`. A company
can have multiple accounts, with domestic number, bank code, IBAN and currency.
Inbox is a purchase-document upload flow, not an email receiver. The repository
has Cloudflare **outbound** Email Sending, but no inbound mail receiver or bank API
integration (Fio or ČS/George).

This change reuses the Next.js app, PostgreSQL and existing company API keys. An
optional Apps Script reads the existing Gmail mailbox and posts notifications to
an authenticated company endpoint. It needs no new mail provider or paid service.
The script is supplied, **not installed or activated** by this PR. No live mailbox,
bank API or production database was accessed to investigate the reported payment.

## Matching rules

Only issued, positive, outstanding invoices and proformas are automatic incoming
payment candidates. Quotes, tax documents, credit notes, drafts, cancelled and
fully paid documents are excluded. Both company and currency must match. There
is no automatic FX conversion and the account's default currency is not substituted
for the currency in the notification or statement.

1. A nonempty VS restricts candidates to the same VS (insignificant leading zeroes
   are normalized). A conflicting VS never falls back to an unrelated amount.
2. With no VS, only documents with an exact outstanding amount are candidates.
3. Among equal VS candidates, exact outstanding amount wins; then a matching
   customer account/IBAN from Contacts breaks ties.
4. Only a unique best candidate is booked. Equal candidates remain unmatched in
   Finance, with ranked suggestions and a manual document selector.

Automatic booking requires a matching VS plus either exact outstanding amount or matching payer account. Without VS, both exact amount and matching payer account are required. A known conflicting contact account blocks automatic booking. Other candidates remain suggestions. Partial payments and overpayments require payer-account corroboration. The payment stores the
entire received amount; its invoice allocation is capped at the outstanding
balance. The remainder is an unallocated overpayment, never silently applied to
another invoice. The bank audit records payment, allocated and excess amounts.
The invoice detail/payment ledger shows the recorded payment; `paidMinor` drives
Zaplaceno / Částečně uhrazeno (overdue documents retain overdue indication).

Company advisory locks serialize bank ingestion and selection. Movement and
invoice row locks, payment creation, allocation, paid-state update and audit insert
share one transaction. Imported movements are matched immediately; the existing
“Automaticky spárovat” action retries queued movements after documents arrive.
Manual selection and invoice settlement validate company, currency and direction
again inside the transaction. Existing outgoing purchase auto-pairing is retained.

## Configure accounts after the change is reviewed and released

Use the existing company switcher and Nastavení → Bankovní účty. No production
account records are created by this change.

| Company | Account reported by owner | Equivalent IBAN | Configuration note |
| --- | --- | --- | --- |
| sivak.ai s.r.o., IČO 23010282 | 6755832339/0800 | CZ66 0800 0000 0067 5583 2339 | Verify account currency in the bank |
| Miroslav Sivák, IČO 73944726 | 2217426263/0800 | CZ31 0800 0000 0022 1742 6263 | Possibly EUR; verify currency and add any other accounts separately |

Both accounts have bank code 0800; the reported OSVČ SWIFT is GIBACZPX. Routing
accepts either domestic form (including leading zeroes/prefix) or a valid IBAN.
Stored domestic number and bank code can be separate. If the stored IBAN and
domestic number conflict, correct the settings; do not guess the destination.
Duplicate representations of one credited account inside a company are rejected
as ambiguous. Accounts in another company cannot route a notification, even if a
document there has the same VS and amount.

## Per-company inbound endpoint

Finance displays the selected company's URL:

```text
POST https://app.manymi.cz/api/bank/inbound/<company-id>
Authorization: Bearer <existing Manymi company API key>
Content-Type: application/json
```

```json
{
  "from": "ceskasporitelna@csas.cz",
  "subject": "Přišla platba",
  "messageId": "<original-bank-message-id>",
  "text": "Částka: 350 000,00 CZK\nNa účet: 6755832339/0800\nDatum připsání: 1. 12. 2026\nZ účtu: 123456789/0800\nVariabilní symbol: 920260001\nZpráva pro příjemce: Úhrada zálohy"
}
```

The API key is created/revoked through existing Nastavení → MCP & API controls.
Its company must match the path; routing then requires the credited account to
match exactly one account in that company. The endpoint accepts **trusted mailbox
bridge input**, not unauthenticated email. A JSON `from` field alone is not proof
of sender authenticity. Keys have the existing company API privileges: store them
only in trusted server-side automation. Never paste them into source, a URL or an
env file. Middleware exempts only this Bearer-authenticated inbound path from
cookie authentication and CSRF checks; normal Finance actions remain protected.

Responses: 201 imported, 200 duplicate, 401 missing/revoked key, 403 wrong company,
413 oversized body, 404 credited account not owned by this company, 422 unsupported notification or ambiguous credited
account, 409 reused source ID with changed payment data. Failure leaves no partial
payment or imported row. Only incoming `Přišla platba` notifications are accepted;
`Odešla platba` is deliberately excluded from this incoming-payment channel.

The parser consumes **plain text**, not MIME or HTML. It accepts labeled Czech
notification fields, CZK/Kč/EUR/other three-letter currency codes, Czech/ISO dates,
domestic accounts and IBANs. Date, credited account, positive amount and currency
are mandatory. Optional VS, sender account, name and message are retained. The
fixtures include synthetic examples and a redacted ČS live notification format
verified on 3 December 2026, including transaction date/time, account-currency
amount and counterparty-account labels. An unrecognized format still fails closed
with 422; extend fixtures and parser against a redacted sample if needed.

## Optional Gmail bridge — manual setup, no new signup

The source is `scripts/bank-gmail-bridge.gs`. In Apps Script under the existing
`mirek@sivak.ai` Google account:

1. Create a script and paste the source. It reads Gmail, writes its own checkpoint
   properties, and sends HTTPS requests only to `app.manymi.cz`.
2. In **Project Settings → Script Properties**, set `MANYMI_TARGETS` to a JSON array
   with one object per company: `{"endpoint":"<URL shown in Finance>","apiKey":"<company key>"}`.
   Enter real values only in Script Properties, not in this repository. Add both
   companies, and include each company only once regardless of account count.
3. Optionally set `BANK_QUERY`. The default searches ČS incoming notifications in
   the last 14 days. For a deliberate initial backfill, use a bounded query such
   as `from:ceskasporitelna@csas.cz subject:"Přišla platba" after:2026/11/30 before:2026/12/03`.
   Restore the rolling query after backfill. Run a small batch first and inspect
   Finance/audit. This does not investigate or fix any production payment until
   the owner deliberately runs it after release.
4. Run `importManymiBankPayments` manually, review Google's permission prompt and
   the results, then optionally create a time-driven trigger (e.g. every 5 minutes).
   No trigger or OAuth grant is installed by this PR.

The script checks Gmail's `mx.google.com` Authentication-Results for DMARC pass
aligned with `csas.cz`, plus exact sender and incoming subject. It preserves the
original Message-ID, posts to the configured companies until the credited account
is accepted, and checkpoints **individual messages**, not entire Gmail threads.
Failed messages are not checkpointed; other messages continue processing. Errors
are surfaced as a failed Apps Script execution for the owner's trigger monitoring.
It does not send emails, alter read state, delete/archive messages, or modify the
old iDoklad forwarding rule. Do not remove an existing forwarding rule until the
new path has been verified by the owner.

Overlapping runs are locked. Checkpoints older than 21 days are pruned; permanent
server receipts still protect replay. A trigger outage longer than the search
window requires a deliberate backfill query. Large backfills should use smaller
date windows to stay inside runtime and property limits. Google documents Gmail
message access and the account-specific [Apps Script quotas](https://developers.google.com/apps-script/guides/services/quotas);
the bridge uses [GmailMessage methods](https://developers.google.com/apps-script/reference/gmail/gmail-message).
No additional subscription is assumed.

### Why no iDoklad-style email address is provisioned

The HTTP endpoint is the per-company inbound destination, **not a functioning
email address**. Sending mail to an invented `bank+...@manymi.cz` would lose it.
The repository's Cloudflare Email Sending does not establish inbound Email Routing,
MX records, a receiver Worker or inbound authentication. Those have not been
configured or purchased here. Future options are an authenticated Cloudflare
Email Routing/Worker receiver on an already-owned domain, or a provider's inbound
webhook if one is already available. Verify the existing account's availability,
free-tier limits, DNS ownership and sender-authentication handling before choosing
one; any new paid service/signup requires a separate decision. The Gmail bridge
and CSV fallback work without provisioning such an address.

## CSV fallback

In Finance select the credited bank account, choose Import CSV, then upload a UTF-8
CSV or paste its contents. Use this canonical format when a bank export has other
column names:

```csv
Datum;Částka;Měna;VS;Protiúčet;Název protiúčtu;Poznámka
1. 12. 2026;350000,00;CZK;920260001;123456789/0800;Lubomír Halamík;Úhrada zálohy
1. 12. 2026;1234,56;EUR;20260001;DE89370400440532013000;Example;Úhrada EUR
```

Credit amounts are positive, debits negative. Date, amount and currency headers
are required. The date must be an unambiguous Datum zaúčtování / Datum připsání column (preferred), or a single generic Datum / Date column. Due-date-only and ambiguous date headers are rejected. Quoted delimiters, newlines and escaped quotes are supported. Invalid
rows reject the entire file rather than substituting today's date or dropping a
malformed amount. The selected account is mandatory, including for files with
several currencies. Split exports by credited account. GPC/ABO were not added:
strengthening the existing CSV path requires no new library or format dependency.

## Replay protection and audit

A company/account-scoped fingerprint covers date, direction, amount, currency, VS
and counterparty account. It excludes names, messages and transport-specific IDs,
so compatible CSV and email records deduplicate. Message-ID aliases are also
recorded; reusing one with changed payment identity is rejected. Import receipts
survive movement/payment deletion. Replaying a reversed payment does **not**
automatically recreate it; explicitly choose the document manually again.
Known-account pre-feature movements are checked as well. Legacy movements with
no credited account cannot be safely correlated; reconcile them before backfill.

Two real transfers with **all fingerprint fields identical on the same day** are
indistinguishable from duplicated notifications in these input formats. The
conservative default counts later identical records across repeated imports as duplicates and avoids a
second booking. Identical rows within one CSV remain separate, manual-only possible duplicates. Verify them against the statement, then explicitly add a separate
manual bank movement if they are truly distinct. Missing counterparty data is treated conservatively as a possible replay of the
same date/amount/currency/VS on that credited account. Conflicting nonempty
counterparty data between sources may prevent cross-source deduplication: import
consistent fields and review existing movements before a mixed-source backfill.
Stable bank transaction IDs would remove these limits; the supplied notification
format does not guarantee one. Do not infer identity from customer name alone.

`bank_audit_events` stores import, automatic/manual pairing, unpairing, payment
reversal and deletion snapshots with company, movement, actor and timestamp. Rows
survive ordinary movement/payment deletion and remain visible in Finance (latest
100). Full history and permanent receipts remain company-scoped in PostgreSQL.
Both new tables enable RLS without public policies; the application accesses them
through the existing server database connection. Schema bootstrap version 12 adds
the tables and nullable import identity columns/indexes on the next authorized
release. No migration or bootstrap was run against production by this work.

## Verification

Run the normal `pnpm lint`, `pnpm typecheck`, `pnpm test`. Use Node 22+ (the locked
Vite version cannot start under Node 18). The bank integration suite is opt-in and
requires **both** `BANK_TEST_DATABASE_URL` and `DATABASE_URL` to equal the same
localhost PostgreSQL URL whose database name is `manymi_bank_test`. Never use a
production URL. It covers concurrent/cross-source replay, partial/overpayments,
ambiguity/manual pairing, company/currency boundaries, endpoint key revocation,
rollback, and replay after reversal/deletion. Pure tests cover parser failures,
quoted CSV, account normalization and matching priorities.

## Review hardening

Movements within **three calendar days** on the same credited account, with equal
amount, direction, currency and VS and compatible payer accounts (equal or missing),
are retained as **possible duplicates**. They are unmatched and manual-only; neither
import nor automatic retry books them. Finance displays the warning and requires
confirmation before manual pairing. Verify these against the bank statement.
Identical rows in one CSV are likewise visible, with stable batch/ordinal source
identities protecting replay. Exact cross-source replays remain deduplicated.

Deliberate unpairing or invoice payment reversal sets `manual_only`; automatic
retry never restores that allocation. Only explicit manual selection can book it.
Documents/contacts are loaded and locked once per batch; debit rows skip invoice
selection. This still uses an atomic batch transaction: split very large statements
into smaller files rather than relying on unbounded serverless request duration.

The Gmail bridge checkpoints messages only when all destinations return the explicit
404 not-owned-account response, preventing personal-account notifications from
failing every run. Authentication, parser and configuration failures still retry.
DMARC sender-domain matching rejects suffixes such as `csas.cz.example`.

**Key scope:** a bank-ingest-only key is not introduced in this patch. Existing API
keys retain broad MCP read/write privileges. Create a **separate key per company
used exclusively by this script**, store it only in Script Properties, restrict
script-editor access, and revoke/rotate it independently. Do not reuse a daily MCP
key. A scoped-key model requires coordinated changes to key management and all API
authentication paths and is deferred rather than presenting a full-privilege key
as least-privilege.

**Shared accounts:** ensure a physical account is configured in only one company
among the bridge targets. Cross-company account uniqueness is not enforced by the
current Settings model; owners must reconcile duplicates before enabling the
bridge. Otherwise the first accepting target determines routing. This constraint
is especially important when configuring additional OSVČ accounts.
