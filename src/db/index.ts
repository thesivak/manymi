import postgres, { type Sql } from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { safeDbErrorFields } from "./errors";
import * as schema from "./schema";
import { SUPERADMIN_EMAILS } from "@/lib/superadmin-config";

const globalForDb = globalThis as unknown as {
  __manymiSql?: Sql;
  __manymiSchemaInit?: Promise<void>;
};

function getDatabaseUrl(): string {
  const url = process.env.DATABASE_URL ?? "";
  if (!url || !url.startsWith("postgres")) {
    throw new Error(
      "DATABASE_URL není nastaveno na PostgreSQL (Supabase). Nastavte DATABASE_URL v .env.local.",
    );
  }
  // Transaction Pooler (6543): session pooler má na serverless strop 15 klientů
  // (EMAXCONNSESSION) a zmražené instance drží spojení otevřená.
  if (url.includes("pooler.supabase.com:5432/")) {
    return url.replace("pooler.supabase.com:5432/", "pooler.supabase.com:6543/");
  }
  return url;
}

function getSqlClient(): Sql {
  if (!globalForDb.__manymiSql) {
    const url = getDatabaseUrl();
    const isLocal = url.includes("localhost") || url.includes("127.0.0.1");
    globalForDb.__manymiSql = postgres(url, {
      prepare: false,
      ssl: isLocal ? false : "require",
      onnotice: () => {},
      // 5 spojení na instanci: stránky pouští 3–7 nezávislých dotazů najednou a bez pipeliningu
      // běží na jednom spojení jen jeden dotaz. Transakční pooler (6543) nemá strop 15 klientů
      // jako session pooler; hlídat jen součet instancí × 5 proti limitu klientů Supavisoru.
      max: 5,
      // Bez pipeliningu: Supavisor v transakčním režimu nezvládá víc dotazů rozeslaných
      // naráz po jednom spojení — backend zůstane „active / ClientRead“ navždy a s poolem
      // max 2 zablokuje celou instanci (30. 11. 2026). 0 = vždy jen jeden dotaz na spojení
      // (1 by v postgres.js pořád dovolila aktivní + jeden ve frontě). Ověřeno proti
      // produkci: 10 × 40 souběžných dotazů OK, s pipeliningem zaseknutí v 1. kole.
      // (`max_pipeline` postgres.js podporuje, jen chybí v jeho typech.)
      ...({ max_pipeline: 0 } as unknown as Record<string, never>),
      idle_timeout: 10,
      max_lifetime: 300,
      connect_timeout: 15,
    });
  }
  return globalForDb.__manymiSql;
}

export function getDb() {
  return drizzle(getSqlClient(), { schema });
}

export const db = new Proxy({} as ReturnType<typeof getDb>, {
  get(_target, prop, receiver) {
    const instance = getDb();
    const value = Reflect.get(instance, prop, receiver);
    return typeof value === "function" ? value.bind(instance) : value;
  },
});

/** Verze, které odpovídá `BOOTSTRAP_STATEMENTS`. */
export const BASELINE_VERSION = 29;

/**
 * Plný bootstrap: prázdná databáze, nebo databáze starší než `BASELINE_VERSION`.
 * ZMRAZENO na verzi 29, už ho neměňte. Obsahuje i historické přepočty dat, které se na
 * databázi s verzí 29 nesmí spustit znovu. Nové změny patří do `DELTA_MIGRATIONS`.
 */
export const BOOTSTRAP_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS user_preferences (
    clerk_user_id TEXT PRIMARY KEY NOT NULL,
    active_company_id TEXT,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS companies (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    ico TEXT NOT NULL DEFAULT '',
    dic TEXT NOT NULL DEFAULT '',
    vat_payer BOOLEAN NOT NULL DEFAULT TRUE,
    vat_period TEXT NOT NULL DEFAULT 'monthly',
    street TEXT NOT NULL DEFAULT '',
    city TEXT NOT NULL DEFAULT '',
    zip TEXT NOT NULL DEFAULT '',
    country TEXT NOT NULL DEFAULT 'Česká republika',
    email TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL DEFAULT '',
    web TEXT NOT NULL DEFAULT '',
    registry_note TEXT NOT NULL DEFAULT '',
    default_due_days INTEGER NOT NULL DEFAULT 14,
    default_vat_rate INTEGER NOT NULL DEFAULT 21,
    default_currency TEXT NOT NULL DEFAULT 'CZK',
    default_rounding BOOLEAN NOT NULL DEFAULT FALSE,
    default_price_type TEXT NOT NULL DEFAULT 'without_vat',
    default_print_lang TEXT NOT NULL DEFAULT 'cs',
    default_note_before TEXT NOT NULL DEFAULT '',
    default_note_after TEXT NOT NULL DEFAULT '',
    accountant_email TEXT NOT NULL DEFAULT '',
    reminder_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    reminder_days_after INTEGER NOT NULL DEFAULT 7,
    thank_you_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    email_templates_json TEXT NOT NULL DEFAULT '{}',
    annual_plan_minor BIGINT NOT NULL DEFAULT 450000000,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `ALTER TABLE companies ADD COLUMN IF NOT EXISTS default_price_type TEXT NOT NULL DEFAULT 'without_vat'`,
  `ALTER TABLE companies ADD COLUMN IF NOT EXISTS default_print_lang TEXT NOT NULL DEFAULT 'cs'`,
  `ALTER TABLE companies ADD COLUMN IF NOT EXISTS accountant_email TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE companies ADD COLUMN IF NOT EXISTS reminder_enabled BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE companies ADD COLUMN IF NOT EXISTS reminder_days_after INTEGER NOT NULL DEFAULT 7`,
  `ALTER TABLE companies ADD COLUMN IF NOT EXISTS thank_you_enabled BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE companies ADD COLUMN IF NOT EXISTS email_templates_json TEXT NOT NULL DEFAULT '{}'`,
  `CREATE TABLE IF NOT EXISTS company_memberships (
    id TEXT PRIMARY KEY NOT NULL,
    company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    clerk_user_id TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'owner',
    created_at TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS company_memberships_company_user_idx ON company_memberships(company_id, clerk_user_id)`,
  `CREATE INDEX IF NOT EXISTS company_memberships_user_idx ON company_memberships(clerk_user_id)`,
  `CREATE TABLE IF NOT EXISTS company_invitations (
    id TEXT PRIMARY KEY NOT NULL,
    company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'accountant',
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS company_invitations_company_idx ON company_invitations(company_id)`,
  `CREATE TABLE IF NOT EXISTS bank_accounts (
    id TEXT PRIMARY KEY NOT NULL,
    company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    label TEXT NOT NULL,
    account_number TEXT NOT NULL,
    bank_code TEXT NOT NULL DEFAULT '',
    iban TEXT NOT NULL DEFAULT '',
    swift TEXT NOT NULL DEFAULT '',
    currency TEXT NOT NULL DEFAULT 'CZK',
    is_default BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS bank_accounts_company_idx ON bank_accounts(company_id)`,
  `CREATE TABLE IF NOT EXISTS number_sequences (
    id TEXT PRIMARY KEY NOT NULL,
    company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    doc_type TEXT NOT NULL DEFAULT 'invoice',
    name TEXT NOT NULL,
    prefix TEXT NOT NULL DEFAULT '',
    separator TEXT NOT NULL DEFAULT '-',
    year INTEGER NOT NULL,
    next_number INTEGER NOT NULL DEFAULT 1,
    padding INTEGER NOT NULL DEFAULT 4,
    is_default BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TEXT NOT NULL
  )`,
  `ALTER TABLE number_sequences ADD COLUMN IF NOT EXISTS separator TEXT NOT NULL DEFAULT '-'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS number_sequences_unique_idx ON number_sequences(company_id, doc_type, prefix, year)`,
  `CREATE TABLE IF NOT EXISTS contacts (
    id TEXT PRIMARY KEY NOT NULL,
    company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    ico TEXT NOT NULL DEFAULT '',
    dic TEXT NOT NULL DEFAULT '',
    vat_payer BOOLEAN NOT NULL DEFAULT FALSE,
    street TEXT NOT NULL DEFAULT '',
    city TEXT NOT NULL DEFAULT '',
    zip TEXT NOT NULL DEFAULT '',
    country TEXT NOT NULL DEFAULT 'Česká republika',
    email TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL DEFAULT '',
    web TEXT NOT NULL DEFAULT '',
    contact_person TEXT NOT NULL DEFAULT '',
    bank_account TEXT NOT NULL DEFAULT '',
    delivery_address TEXT NOT NULL DEFAULT '',
    default_due_days INTEGER,
    default_discount_percent INTEGER NOT NULL DEFAULT 0,
    note TEXT NOT NULL DEFAULT '',
    ares_verified_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `ALTER TABLE contacts ADD COLUMN IF NOT EXISTS contact_person TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE contacts ADD COLUMN IF NOT EXISTS bank_account TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE contacts ADD COLUMN IF NOT EXISTS delivery_address TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE contacts ADD COLUMN IF NOT EXISTS default_discount_percent INTEGER NOT NULL DEFAULT 0`,
  `CREATE INDEX IF NOT EXISTS contacts_company_idx ON contacts(company_id)`,
  `CREATE INDEX IF NOT EXISTS contacts_ico_idx ON contacts(company_id, ico)`,
  `CREATE TABLE IF NOT EXISTS invoices (
    id TEXT PRIMARY KEY NOT NULL,
    company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    sequence_id TEXT REFERENCES number_sequences(id) ON DELETE SET NULL,
    contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL,
    doc_type TEXT NOT NULL DEFAULT 'invoice',
    number TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft',
    quote_status TEXT NOT NULL DEFAULT 'open',
    description TEXT NOT NULL DEFAULT '',
    issue_date TEXT NOT NULL,
    duzp TEXT NOT NULL,
    due_date TEXT NOT NULL,
    payment_method TEXT NOT NULL DEFAULT 'bank_transfer',
    variable_symbol TEXT NOT NULL DEFAULT '',
    constant_symbol TEXT NOT NULL DEFAULT '',
    order_number TEXT NOT NULL DEFAULT '',
    discount_percent INTEGER NOT NULL DEFAULT 0,
    currency TEXT NOT NULL DEFAULT 'CZK',
    exchange_rate_milli BIGINT NOT NULL DEFAULT 1000,
    print_language TEXT NOT NULL DEFAULT 'cs',
    price_type TEXT NOT NULL DEFAULT 'without_vat',
    vat_mode TEXT NOT NULL DEFAULT 'standard',
    round_to_whole BOOLEAN NOT NULL DEFAULT FALSE,
    show_qr BOOLEAN NOT NULL DEFAULT TRUE,
    note_before TEXT NOT NULL DEFAULT '',
    note_after TEXT NOT NULL DEFAULT '',
    tags_json TEXT NOT NULL DEFAULT '[]',
    related_document_id TEXT,
    proforma_deduction_minor BIGINT NOT NULL DEFAULT 0,
    recurring_id TEXT,
    exported_at TEXT,
    supplier_snapshot_json TEXT NOT NULL,
    customer_snapshot_json TEXT NOT NULL,
    bank_snapshot_json TEXT NOT NULL,
    subtotal_minor BIGINT NOT NULL DEFAULT 0,
    vat_total_minor BIGINT NOT NULL DEFAULT 0,
    rounding_minor BIGINT NOT NULL DEFAULT 0,
    total_minor BIGINT NOT NULL DEFAULT 0,
    paid_minor BIGINT NOT NULL DEFAULT 0,
    spayd_string TEXT NOT NULL DEFAULT '',
    issued_at TEXT,
    paid_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS quote_status TEXT NOT NULL DEFAULT 'open'`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS exchange_rate_milli BIGINT NOT NULL DEFAULT 1000`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS print_language TEXT NOT NULL DEFAULT 'cs'`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS price_type TEXT NOT NULL DEFAULT 'without_vat'`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS tags_json TEXT NOT NULL DEFAULT '[]'`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS related_document_id TEXT`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS proforma_deduction_minor BIGINT NOT NULL DEFAULT 0`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS recurring_id TEXT`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS exported_at TEXT`,
  `CREATE INDEX IF NOT EXISTS invoices_company_issue_idx ON invoices(company_id, issue_date)`,
  `CREATE INDEX IF NOT EXISTS invoices_contact_idx ON invoices(contact_id)`,
  `CREATE TABLE IF NOT EXISTS invoice_items (
    id TEXT PRIMARY KEY NOT NULL,
    invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
    position INTEGER NOT NULL DEFAULT 0,
    description TEXT NOT NULL,
    quantity_milli BIGINT NOT NULL DEFAULT 1000,
    unit TEXT NOT NULL DEFAULT 'ks',
    unit_price_minor BIGINT NOT NULL DEFAULT 0,
    price_type TEXT NOT NULL DEFAULT 'without_vat',
    catalog_item_id TEXT,
    vat_rate INTEGER NOT NULL DEFAULT 21,
    subtotal_minor BIGINT NOT NULL DEFAULT 0,
    vat_minor BIGINT NOT NULL DEFAULT 0,
    total_minor BIGINT NOT NULL DEFAULT 0
  )`,
  `ALTER TABLE invoice_items ADD COLUMN IF NOT EXISTS price_type TEXT NOT NULL DEFAULT 'without_vat'`,
  `ALTER TABLE invoice_items ADD COLUMN IF NOT EXISTS catalog_item_id TEXT`,
  `CREATE INDEX IF NOT EXISTS invoice_items_invoice_idx ON invoice_items(invoice_id)`,
  `CREATE TABLE IF NOT EXISTS document_attachments (
    id TEXT PRIMARY KEY NOT NULL,
    company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    owner_type TEXT NOT NULL DEFAULT 'invoice',
    owner_id TEXT NOT NULL,
    filename TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    content_base64 TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS doc_attachments_owner_idx ON document_attachments(owner_type, owner_id)`,
  `CREATE TABLE IF NOT EXISTS invoice_templates (
    id TEXT PRIMARY KEY NOT NULL,
    company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    doc_type TEXT NOT NULL DEFAULT 'invoice',
    contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL,
    customer_snapshot_json TEXT NOT NULL DEFAULT '{}',
    description TEXT NOT NULL DEFAULT '',
    due_days INTEGER NOT NULL DEFAULT 14,
    payment_method TEXT NOT NULL DEFAULT 'bank_transfer',
    currency TEXT NOT NULL DEFAULT 'CZK',
    vat_mode TEXT NOT NULL DEFAULT 'standard',
    price_type TEXT NOT NULL DEFAULT 'without_vat',
    discount_percent INTEGER NOT NULL DEFAULT 0,
    items_json TEXT NOT NULL DEFAULT '[]',
    note_before TEXT NOT NULL DEFAULT '',
    note_after TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS invoice_templates_company_idx ON invoice_templates(company_id)`,
  `CREATE TABLE IF NOT EXISTS recurring_invoices (
    id TEXT PRIMARY KEY NOT NULL,
    company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    doc_type TEXT NOT NULL DEFAULT 'invoice',
    contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL,
    customer_snapshot_json TEXT NOT NULL DEFAULT '{}',
    description TEXT NOT NULL DEFAULT '',
    frequency TEXT NOT NULL DEFAULT 'monthly',
    interval_count INTEGER NOT NULL DEFAULT 1,
    start_date TEXT NOT NULL,
    next_run_date TEXT NOT NULL,
    end_date TEXT,
    due_days INTEGER NOT NULL DEFAULT 14,
    currency TEXT NOT NULL DEFAULT 'CZK',
    vat_mode TEXT NOT NULL DEFAULT 'standard',
    discount_percent INTEGER NOT NULL DEFAULT 0,
    items_json TEXT NOT NULL DEFAULT '[]',
    send_email BOOLEAN NOT NULL DEFAULT FALSE,
    send_to_accountant BOOLEAN NOT NULL DEFAULT FALSE,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    last_run_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS recurring_invoices_company_idx ON recurring_invoices(company_id)`,
  `ALTER TABLE recurring_invoices ADD COLUMN IF NOT EXISTS sequence_id TEXT`,
  `ALTER TABLE recurring_invoices ADD COLUMN IF NOT EXISTS order_number TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE recurring_invoices ADD COLUMN IF NOT EXISTS issue_last_day_of_month BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE recurring_invoices ADD COLUMN IF NOT EXISTS end_mode TEXT NOT NULL DEFAULT 'never'`,
  `ALTER TABLE recurring_invoices ADD COLUMN IF NOT EXISTS max_occurrences INTEGER`,
  `ALTER TABLE recurring_invoices ADD COLUMN IF NOT EXISTS issued_count INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE recurring_invoices ADD COLUMN IF NOT EXISTS duzp_mode TEXT NOT NULL DEFAULT 'issue_date'`,
  `ALTER TABLE recurring_invoices ADD COLUMN IF NOT EXISTS payment_method TEXT NOT NULL DEFAULT 'bank_transfer'`,
  `ALTER TABLE recurring_invoices ADD COLUMN IF NOT EXISTS bank_account_id TEXT`,
  `ALTER TABLE recurring_invoices ADD COLUMN IF NOT EXISTS constant_symbol TEXT NOT NULL DEFAULT '0308'`,
  `ALTER TABLE recurring_invoices ADD COLUMN IF NOT EXISTS price_type TEXT NOT NULL DEFAULT 'without_vat'`,
  `ALTER TABLE recurring_invoices ADD COLUMN IF NOT EXISTS print_language TEXT NOT NULL DEFAULT 'cs'`,
  `ALTER TABLE recurring_invoices ADD COLUMN IF NOT EXISTS note_before TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE recurring_invoices ADD COLUMN IF NOT EXISTS note_after TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE recurring_invoices ADD COLUMN IF NOT EXISTS internal_note TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE recurring_invoices ADD COLUMN IF NOT EXISTS tags_json TEXT NOT NULL DEFAULT '[]'`,
  `ALTER TABLE recurring_invoices ADD COLUMN IF NOT EXISTS send_copy_to_self BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE recurring_invoices ADD COLUMN IF NOT EXISTS send_to_other_emails TEXT NOT NULL DEFAULT ''`,
  `CREATE TABLE IF NOT EXISTS email_logs (
    id TEXT PRIMARY KEY NOT NULL,
    company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    document_id TEXT,
    document_number TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'invoice',
    recipient_email TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'sent',
    sent_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS email_logs_company_idx ON email_logs(company_id)`,
  `CREATE TABLE IF NOT EXISTS purchases (
    id TEXT PRIMARY KEY NOT NULL,
    company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    doc_type TEXT NOT NULL DEFAULT 'received_invoice',
    number TEXT NOT NULL,
    external_number TEXT NOT NULL DEFAULT '',
    supplier_id TEXT REFERENCES contacts(id) ON DELETE SET NULL,
    supplier_snapshot_json TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    received_date TEXT NOT NULL,
    issue_date TEXT NOT NULL,
    duzp TEXT NOT NULL,
    due_date TEXT NOT NULL,
    variable_symbol TEXT NOT NULL DEFAULT '',
    payment_method TEXT NOT NULL DEFAULT 'bank_transfer',
    currency TEXT NOT NULL DEFAULT 'CZK',
    vat_mode TEXT NOT NULL DEFAULT 'standard',
    subtotal_minor BIGINT NOT NULL DEFAULT 0,
    vat_total_minor BIGINT NOT NULL DEFAULT 0,
    total_minor BIGINT NOT NULL DEFAULT 0,
    paid_minor BIGINT NOT NULL DEFAULT 0,
    paid_at TEXT,
    items_json TEXT NOT NULL DEFAULT '[]',
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS purchases_company_idx ON purchases(company_id)`,
  `CREATE TABLE IF NOT EXISTS inbox_items (
    id TEXT PRIMARY KEY NOT NULL,
    company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    filename TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    content_base64 TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    extracted_json TEXT NOT NULL DEFAULT '{}',
    converted_purchase_id TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS inbox_items_company_idx ON inbox_items(company_id)`,
  `CREATE TABLE IF NOT EXISTS catalog_items (
    id TEXT PRIMARY KEY NOT NULL,
    company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    sku TEXT NOT NULL DEFAULT '',
    ean TEXT NOT NULL DEFAULT '',
    unit TEXT NOT NULL DEFAULT 'ks',
    unit_price_minor BIGINT NOT NULL DEFAULT 0,
    price_type TEXT NOT NULL DEFAULT 'without_vat',
    vat_rate INTEGER NOT NULL DEFAULT 21,
    currency TEXT NOT NULL DEFAULT 'CZK',
    track_stock BOOLEAN NOT NULL DEFAULT FALSE,
    stock_quantity_milli BIGINT NOT NULL DEFAULT 0,
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS catalog_items_company_idx ON catalog_items(company_id)`,
  `CREATE TABLE IF NOT EXISTS stock_movements (
    id TEXT PRIMARY KEY NOT NULL,
    company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    catalog_item_id TEXT NOT NULL REFERENCES catalog_items(id) ON DELETE CASCADE,
    direction TEXT NOT NULL DEFAULT 'in',
    quantity_milli BIGINT NOT NULL,
    unit_price_minor BIGINT NOT NULL DEFAULT 0,
    source_doc_type TEXT NOT NULL DEFAULT 'manual',
    source_doc_id TEXT,
    note TEXT NOT NULL DEFAULT '',
    moved_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS stock_movements_company_idx ON stock_movements(company_id)`,
  `CREATE TABLE IF NOT EXISTS payments (
    id TEXT PRIMARY KEY NOT NULL,
    company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    direction TEXT NOT NULL DEFAULT 'in',
    amount_minor BIGINT NOT NULL,
    currency TEXT NOT NULL DEFAULT 'CZK',
    paid_at TEXT NOT NULL,
    method TEXT NOT NULL DEFAULT 'bank_transfer',
    variable_symbol TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  )`,
  `ALTER TABLE payments ADD COLUMN IF NOT EXISTS direction TEXT NOT NULL DEFAULT 'in'`,
  `CREATE INDEX IF NOT EXISTS payments_company_idx ON payments(company_id)`,
  `CREATE TABLE IF NOT EXISTS payment_allocations (
    id TEXT PRIMARY KEY NOT NULL,
    payment_id TEXT NOT NULL REFERENCES payments(id) ON DELETE CASCADE,
    invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
    amount_minor BIGINT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS payment_allocations_invoice_idx ON payment_allocations(invoice_id)`,
  `CREATE INDEX IF NOT EXISTS payment_allocations_payment_idx ON payment_allocations(payment_id)`,
  `CREATE TABLE IF NOT EXISTS bank_transactions (
    id TEXT PRIMARY KEY NOT NULL,
    company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    bank_account_id TEXT REFERENCES bank_accounts(id) ON DELETE SET NULL,
    direction TEXT NOT NULL DEFAULT 'credit',
    amount_minor BIGINT NOT NULL,
    currency TEXT NOT NULL DEFAULT 'CZK',
    booked_at TEXT NOT NULL,
    counterparty_name TEXT NOT NULL DEFAULT '',
    counterparty_account TEXT NOT NULL DEFAULT '',
    variable_symbol TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    match_status TEXT NOT NULL DEFAULT 'unmatched',
    matched_invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL,
    matched_purchase_id TEXT REFERENCES purchases(id) ON DELETE SET NULL,
    payment_id TEXT REFERENCES payments(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS bank_transactions_company_idx ON bank_transactions(company_id)`,
  `ALTER TABLE bank_transactions ADD COLUMN IF NOT EXISTS manual_only BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE bank_transactions ADD COLUMN IF NOT EXISTS possible_duplicate BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE bank_transactions ADD COLUMN IF NOT EXISTS import_key TEXT`,
  `ALTER TABLE bank_transactions ADD COLUMN IF NOT EXISTS source_key TEXT`,
  `ALTER TABLE bank_transactions ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'manual'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS bank_transactions_import_idx ON bank_transactions(company_id, import_key)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS bank_transactions_source_idx ON bank_transactions(company_id, source_key)`,
  `CREATE TABLE IF NOT EXISTS bank_import_receipts (
    id TEXT PRIMARY KEY NOT NULL,
    company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    identity_key TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    core_key TEXT NOT NULL,
    counterparty_account TEXT NOT NULL,
    transaction_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS bank_import_receipts_identity_idx ON bank_import_receipts(company_id, identity_key)`,
  `CREATE INDEX IF NOT EXISTS bank_import_receipts_core_idx ON bank_import_receipts(company_id, core_key)`,
  `ALTER TABLE bank_import_receipts ENABLE ROW LEVEL SECURITY`,
  `CREATE TABLE IF NOT EXISTS bank_audit_events (
    id TEXT PRIMARY KEY NOT NULL,
    company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    transaction_id TEXT NOT NULL,
    action TEXT NOT NULL,
    actor TEXT NOT NULL,
    detail_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS bank_audit_company_idx ON bank_audit_events(company_id)`,
  // Server-only access through the existing PostgreSQL connection; no Data API policies.
  `ALTER TABLE bank_audit_events ENABLE ROW LEVEL SECURITY`,
  `CREATE TABLE IF NOT EXISTS cash_registers (
    id TEXT PRIMARY KEY NOT NULL,
    company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    currency TEXT NOT NULL DEFAULT 'CZK',
    initial_balance_minor BIGINT NOT NULL DEFAULT 0,
    is_default BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS cash_registers_company_idx ON cash_registers(company_id)`,
  `CREATE TABLE IF NOT EXISTS cash_vouchers (
    id TEXT PRIMARY KEY NOT NULL,
    company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    cash_register_id TEXT NOT NULL REFERENCES cash_registers(id) ON DELETE CASCADE,
    number TEXT NOT NULL,
    direction TEXT NOT NULL DEFAULT 'in',
    amount_minor BIGINT NOT NULL,
    currency TEXT NOT NULL DEFAULT 'CZK',
    issued_at TEXT NOT NULL,
    counterparty_name TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL,
    purchase_id TEXT REFERENCES purchases(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS cash_vouchers_company_idx ON cash_vouchers(company_id)`,
  `CREATE TABLE IF NOT EXISTS api_keys (
    id TEXT PRIMARY KEY NOT NULL,
    company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    key_prefix TEXT NOT NULL,
    key_hash TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS api_keys_hash_idx ON api_keys(key_hash)`,
  `CREATE INDEX IF NOT EXISTS api_keys_company_idx ON api_keys(company_id)`,
  // Autentizace (Better Auth) — v EU databázi, ne u třetí strany
  `CREATE TABLE IF NOT EXISTS auth_users (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    email_verified BOOLEAN NOT NULL DEFAULT FALSE,
    image TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS auth_sessions (
    id TEXT PRIMARY KEY NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    token TEXT NOT NULL UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ip_address TEXT,
    user_agent TEXT,
    user_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE
  )`,
  `CREATE INDEX IF NOT EXISTS auth_sessions_user_idx ON auth_sessions(user_id)`,
  `CREATE TABLE IF NOT EXISTS auth_accounts (
    id TEXT PRIMARY KEY NOT NULL,
    account_id TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
    access_token TEXT,
    refresh_token TEXT,
    id_token TEXT,
    access_token_expires_at TIMESTAMPTZ,
    refresh_token_expires_at TIMESTAMPTZ,
    scope TEXT,
    password TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS auth_accounts_user_idx ON auth_accounts(user_id)`,
  `CREATE TABLE IF NOT EXISTS auth_verifications (
    id TEXT PRIMARY KEY NOT NULL,
    identifier TEXT NOT NULL,
    value TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS auth_verifications_identifier_idx ON auth_verifications(identifier)`,
  `CREATE TABLE IF NOT EXISTS auth_rate_limits (
    id TEXT PRIMARY KEY NOT NULL,
    key TEXT NOT NULL UNIQUE,
    count INTEGER NOT NULL,
    last_request BIGINT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS legal_acceptances (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL,
    email TEXT NOT NULL,
    documents_version TEXT NOT NULL,
    method TEXT NOT NULL,
    ip_address TEXT,
    user_agent TEXT,
    accepted_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS legal_acceptances_user_idx ON legal_acceptances(user_id, documents_version)`,
  // Waitlist uzavřené bety (landing page)
  `CREATE TABLE IF NOT EXISTS waitlist_entries (
    id TEXT PRIMARY KEY NOT NULL,
    email TEXT NOT NULL,
    name TEXT,
    company TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS waitlist_entries_email_idx ON waitlist_entries(email)`,
  `ALTER TABLE waitlist_entries ADD COLUMN IF NOT EXISTS invited_at TEXT`,
  // OAuth 2.1 server pro AI asistenty (MCP) — klíče JWT, klienti, tokeny (hashované), souhlasy
  `CREATE TABLE IF NOT EXISTS auth_jwks (
    id TEXT PRIMARY KEY NOT NULL,
    public_key TEXT NOT NULL,
    private_key TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    expires_at TIMESTAMPTZ,
    alg TEXT,
    crv TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS oauth_clients (
    id TEXT PRIMARY KEY NOT NULL,
    client_id TEXT NOT NULL UNIQUE,
    client_secret TEXT,
    client_discovery_id TEXT,
    disabled BOOLEAN DEFAULT FALSE,
    skip_consent BOOLEAN,
    enable_end_session BOOLEAN,
    subject_type TEXT,
    scopes TEXT[],
    client_credentials_scopes TEXT[],
    user_id TEXT REFERENCES auth_users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ,
    name TEXT,
    uri TEXT,
    icon TEXT,
    contacts TEXT[],
    tos TEXT,
    policy TEXT,
    software_id TEXT,
    software_version TEXT,
    software_statement TEXT,
    redirect_uris TEXT[] NOT NULL,
    post_logout_redirect_uris TEXT[],
    backchannel_logout_uri TEXT,
    backchannel_logout_session_required BOOLEAN,
    token_endpoint_auth_method TEXT,
    application_type TEXT,
    jwks TEXT,
    jwks_uri TEXT,
    grant_types TEXT[],
    response_types TEXT[],
    require_pkce BOOLEAN,
    dpop_bound_access_tokens BOOLEAN DEFAULT FALSE,
    reference_id TEXT,
    metadata JSONB
  )`,
  `CREATE TABLE IF NOT EXISTS oauth_resources (
    id TEXT PRIMARY KEY NOT NULL,
    identifier TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    access_token_ttl INTEGER,
    refresh_token_ttl INTEGER,
    signing_algorithm TEXT,
    signing_key_id TEXT,
    allowed_scopes TEXT[],
    custom_claims JSONB,
    dpop_bound_access_tokens_required BOOLEAN DEFAULT FALSE,
    disabled BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ,
    policy_version INTEGER DEFAULT 1,
    metadata JSONB
  )`,
  `CREATE TABLE IF NOT EXISTS oauth_client_resources (
    id TEXT PRIMARY KEY NOT NULL,
    client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
    resource_id TEXT NOT NULL REFERENCES oauth_resources(identifier) ON DELETE CASCADE,
    metadata JSONB,
    created_at TIMESTAMPTZ
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS oauth_client_resources_idx ON oauth_client_resources(client_id, resource_id)`,
  `CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (
    id TEXT PRIMARY KEY NOT NULL,
    token TEXT NOT NULL UNIQUE,
    client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
    session_id TEXT REFERENCES auth_sessions(id) ON DELETE SET NULL,
    user_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
    reference_id TEXT,
    authorization_code_id TEXT,
    resources TEXT[],
    requested_user_info_claims TEXT[],
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    revoked TIMESTAMPTZ,
    rotated_at TIMESTAMPTZ,
    rotation_replay_response TEXT,
    rotation_replay_expires_at TIMESTAMPTZ,
    auth_time TIMESTAMPTZ,
    confirmation JSONB,
    scopes TEXT[] NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS oauth_refresh_tokens_user_idx ON oauth_refresh_tokens(user_id)`,
  `CREATE TABLE IF NOT EXISTS oauth_access_tokens (
    id TEXT PRIMARY KEY NOT NULL,
    token TEXT NOT NULL UNIQUE,
    client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
    session_id TEXT REFERENCES auth_sessions(id) ON DELETE SET NULL,
    user_id TEXT REFERENCES auth_users(id) ON DELETE CASCADE,
    reference_id TEXT,
    authorization_code_id TEXT,
    resources TEXT[],
    requested_user_info_claims TEXT[],
    refresh_id TEXT REFERENCES oauth_refresh_tokens(id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    revoked TIMESTAMPTZ,
    confirmation JSONB,
    scopes TEXT[] NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS oauth_access_tokens_user_idx ON oauth_access_tokens(user_id)`,
  `CREATE TABLE IF NOT EXISTS oauth_consents (
    id TEXT PRIMARY KEY NOT NULL,
    client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
    user_id TEXT REFERENCES auth_users(id) ON DELETE CASCADE,
    reference_id TEXT,
    resources TEXT[],
    requested_user_info_claims TEXT[],
    scopes TEXT[] NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS oauth_consents_user_idx ON oauth_consents(user_id)`,
  `CREATE TABLE IF NOT EXISTS oauth_company_selections (
    session_id TEXT PRIMARY KEY NOT NULL REFERENCES auth_sessions(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
    company_id TEXT NOT NULL,
    selected_at TIMESTAMPTZ NOT NULL
  )`,
  // Superadmin (plugin admin): role, blokace, impersonace a audit
  `ALTER TABLE auth_users ADD COLUMN IF NOT EXISTS role TEXT`,
  `ALTER TABLE auth_users ADD COLUMN IF NOT EXISTS banned BOOLEAN DEFAULT FALSE`,
  `ALTER TABLE auth_users ADD COLUMN IF NOT EXISTS ban_reason TEXT`,
  `ALTER TABLE auth_users ADD COLUMN IF NOT EXISTS ban_expires TIMESTAMPTZ`,
  `ALTER TABLE auth_sessions ADD COLUMN IF NOT EXISTS impersonated_by TEXT`,
  `CREATE TABLE IF NOT EXISTS admin_audit_log (
    id TEXT PRIMARY KEY NOT NULL,
    admin_user_id TEXT NOT NULL,
    admin_email TEXT NOT NULL,
    action TEXT NOT NULL,
    target_user_id TEXT,
    target_email TEXT,
    reason TEXT,
    ip_address TEXT,
    created_at TIMESTAMPTZ NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS admin_audit_log_created_idx ON admin_audit_log(created_at)`,
  // Role „admin“ smí mít jen superadmin; komukoli jinému se odebere.
  `UPDATE auth_users SET role = NULL WHERE role = 'admin' AND lower(email) NOT IN (${SUPERADMIN_EMAILS.map((e) => `'${e.replace(/'/g, "''")}'`).join(", ")})`,
  `UPDATE auth_users SET role = 'admin' WHERE email_verified = TRUE AND lower(email) IN (${SUPERADMIN_EMAILS.map((e) => `'${e.replace(/'/g, "''")}'`).join(", ")})`,
  `CREATE TABLE IF NOT EXISTS oauth_client_assertions (
    id TEXT PRIMARY KEY NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL
  )`,
  // Schema v13: česká daňová a účetní shoda (ZDPH, ZoÚ, ČNB kurzy, zálohy § 37a, dobropisy § 42–45, audit)
  `ALTER TABLE companies ADD COLUMN IF NOT EXISTS vat_status TEXT NOT NULL DEFAULT 'vat_payer'`,
  `UPDATE companies SET vat_status = CASE WHEN vat_payer THEN 'vat_payer' ELSE 'non_vat_payer' END WHERE vat_status = 'vat_payer' AND vat_payer = FALSE`,
  `ALTER TABLE contacts ADD COLUMN IF NOT EXISTS adis_verified_at TEXT`,
  `ALTER TABLE contacts ADD COLUMN IF NOT EXISTS unreliable_vat_payer BOOLEAN`,
  `ALTER TABLE contacts ADD COLUMN IF NOT EXISTS published_bank_accounts_json TEXT NOT NULL DEFAULT '[]'`,
  `ALTER TABLE contacts ADD COLUMN IF NOT EXISTS vies_verified_at TEXT`,
  `ALTER TABLE contacts ADD COLUMN IF NOT EXISTS vies_consultation_number TEXT`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS specific_symbol TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS exchange_rate TEXT NOT NULL DEFAULT '1'`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS exchange_rate_amount INTEGER NOT NULL DEFAULT 1`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS exchange_rate_date TEXT`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS exchange_rate_source TEXT NOT NULL DEFAULT 'cnb'`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS vat_regime TEXT NOT NULL DEFAULT 'domestic'`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS pdp_code TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS vat_clause TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS internal_note TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS source_payment_id TEXT`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS original_document_number TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS original_duzp TEXT`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS correction_reason TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS correction_type TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS sent_at TEXT`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS cancelled_at TEXT`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS cancel_reason TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS subtotal_czk_minor BIGINT NOT NULL DEFAULT 0`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS vat_total_czk_minor BIGINT NOT NULL DEFAULT 0`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS total_czk_minor BIGINT NOT NULL DEFAULT 0`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS vat_breakdown_json TEXT`,
  // Backfill režimu DPH pro starší doklady: rozlišíme EU B2B (cizí EU DIČ) vs tuzemské PDP (§ 92a).
  `UPDATE invoices SET vat_regime = CASE
      WHEN vat_mode = 'non_vat' THEN 'non_vat'
      WHEN vat_mode = 'reverse_charge' THEN CASE
        WHEN customer_snapshot_json ~* '"dic"\\s*:\\s*"(AT|BE|BG|CY|DE|DK|EE|EL|ES|FI|FR|HR|HU|IE|IT|LT|LU|LV|MT|NL|PL|PT|RO|SE|SI|SK)[A-Z0-9]+' THEN 'eu_service_rc'
        ELSE 'domestic_rc_92a'
      END
      ELSE 'domestic'
    END WHERE vat_regime = 'domestic' AND vat_mode <> 'standard'`,
  // Backfill přesného kurzu a CZK částek pro CZK i legacy cizoměnové doklady (aby staré EUR/USD neukazovaly 0 Kč).
  // Přepis `exchange_rate = '1'` z `exchange_rate_milli` provádíme jen u skutečného 1/1 placeholderu (nikoli 1/100 HUF!).
  `UPDATE invoices SET exchange_rate = trim(trailing '.' from trim(trailing '0' from round(exchange_rate_milli::numeric / 1000.0, 4)::text)) WHERE currency <> 'CZK' AND exchange_rate = '1' AND GREATEST(1, COALESCE(exchange_rate_amount, 1)) = 1 AND exchange_rate_milli > 0 AND exchange_rate_milli <> 1000`,
  `UPDATE invoices SET subtotal_czk_minor = subtotal_minor, vat_total_czk_minor = vat_total_minor, total_czk_minor = total_minor WHERE currency = 'CZK' AND total_czk_minor = 0 AND (total_minor <> 0 OR subtotal_minor <> 0 OR vat_total_minor <> 0)`,
  `UPDATE invoices
   SET subtotal_czk_minor = round(subtotal_minor::numeric * COALESCE(
         CASE
           WHEN REPLACE(TRIM(COALESCE(exchange_rate, '')), ',', '.') ~ '^[0-9]+(\\.[0-9]+)?$' THEN
             CASE
               WHEN REPLACE(TRIM(exchange_rate), ',', '.')::numeric > 0
                 AND (COALESCE(exchange_rate_source, '') IN ('manual', 'fixed', 'inherited')
                   OR NOT (REPLACE(TRIM(exchange_rate), ',', '.')::numeric = 1 AND GREATEST(1, COALESCE(exchange_rate_amount, 1)) = 1))
               THEN REPLACE(TRIM(exchange_rate), ',', '.')::numeric / GREATEST(1, COALESCE(exchange_rate_amount, 1))
               ELSE NULL
             END
           ELSE NULL
         END,
         exchange_rate_milli::numeric / 1000.0
       )),
       vat_total_czk_minor = round(vat_total_minor::numeric * COALESCE(
         CASE
           WHEN REPLACE(TRIM(COALESCE(exchange_rate, '')), ',', '.') ~ '^[0-9]+(\\.[0-9]+)?$' THEN
             CASE
               WHEN REPLACE(TRIM(exchange_rate), ',', '.')::numeric > 0
                 AND (COALESCE(exchange_rate_source, '') IN ('manual', 'fixed', 'inherited')
                   OR NOT (REPLACE(TRIM(exchange_rate), ',', '.')::numeric = 1 AND GREATEST(1, COALESCE(exchange_rate_amount, 1)) = 1))
               THEN REPLACE(TRIM(exchange_rate), ',', '.')::numeric / GREATEST(1, COALESCE(exchange_rate_amount, 1))
               ELSE NULL
             END
           ELSE NULL
         END,
         exchange_rate_milli::numeric / 1000.0
       )),
       total_czk_minor = round(total_minor::numeric * COALESCE(
         CASE
           WHEN REPLACE(TRIM(COALESCE(exchange_rate, '')), ',', '.') ~ '^[0-9]+(\\.[0-9]+)?$' THEN
             CASE
               WHEN REPLACE(TRIM(exchange_rate), ',', '.')::numeric > 0
                 AND (COALESCE(exchange_rate_source, '') IN ('manual', 'fixed', 'inherited')
                   OR NOT (REPLACE(TRIM(exchange_rate), ',', '.')::numeric = 1 AND GREATEST(1, COALESCE(exchange_rate_amount, 1)) = 1))
               THEN REPLACE(TRIM(exchange_rate), ',', '.')::numeric / GREATEST(1, COALESCE(exchange_rate_amount, 1))
               ELSE NULL
             END
           ELSE NULL
         END,
         exchange_rate_milli::numeric / 1000.0
       ))
   WHERE currency <> 'CZK'
     AND total_czk_minor = 0
     AND total_minor <> 0
     AND (vat_breakdown_json IS NULL OR TRIM(vat_breakdown_json) = '')
     AND proforma_deduction_minor = 0
     AND (
       (exchange_rate_milli > 0 AND (exchange_rate_milli <> 1000 OR exchange_rate_source IN ('manual', 'fixed', 'inherited')))
       OR (
         CASE
           WHEN REPLACE(TRIM(COALESCE(exchange_rate, '')), ',', '.') ~ '^[0-9]+(\\.[0-9]+)?$'
             THEN REPLACE(TRIM(exchange_rate), ',', '.')::numeric
           ELSE NULL
         END > 0
         AND (
           COALESCE(exchange_rate_source, '') IN ('manual', 'fixed', 'inherited')
           OR NOT (
             CASE
               WHEN REPLACE(TRIM(COALESCE(exchange_rate, '')), ',', '.') ~ '^[0-9]+(\\.[0-9]+)?$'
                 THEN REPLACE(TRIM(exchange_rate), ',', '.')::numeric
               ELSE NULL
             END = 1
             AND GREATEST(1, COALESCE(exchange_rate_amount, 1)) = 1
           )
         )
       )
     )`,
  `DROP INDEX IF EXISTS invoices_company_number_idx`,
  `CREATE UNIQUE INDEX IF NOT EXISTS invoices_company_doctype_number_idx ON invoices(company_id, doc_type, number)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS invoices_source_payment_active_idx ON invoices(company_id, source_payment_id) WHERE source_payment_id IS NOT NULL AND status <> 'cancelled'`,
  `CREATE INDEX IF NOT EXISTS invoices_company_duzp_idx ON invoices(company_id, duzp)`,
  `ALTER TABLE recurring_invoices ADD COLUMN IF NOT EXISTS vat_regime TEXT NOT NULL DEFAULT 'domestic'`,
  `ALTER TABLE recurring_invoices ADD COLUMN IF NOT EXISTS pdp_code TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE invoice_items ADD COLUMN IF NOT EXISTS tax_category TEXT NOT NULL DEFAULT 'standard'`,
  `ALTER TABLE invoice_items ADD COLUMN IF NOT EXISTS pdp_code TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS exchange_rate TEXT NOT NULL DEFAULT '1'`,
  `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS exchange_rate_amount INTEGER NOT NULL DEFAULT 1`,
  `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS exchange_rate_date TEXT`,
  `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS exchange_rate_source TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS vat_regime TEXT NOT NULL DEFAULT 'domestic'`,
  `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active'`,
  `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS cancelled_at TEXT`,
  `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS cancel_reason TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS subtotal_czk_minor BIGINT NOT NULL DEFAULT 0`,
  `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS vat_total_czk_minor BIGINT NOT NULL DEFAULT 0`,
  `ALTER TABLE purchases ADD COLUMN IF NOT EXISTS total_czk_minor BIGINT NOT NULL DEFAULT 0`,
  `UPDATE purchases SET subtotal_czk_minor = subtotal_minor, vat_total_czk_minor = vat_total_minor, total_czk_minor = total_minor WHERE currency = 'CZK' AND total_czk_minor = 0 AND total_minor <> 0`,
  // Bezpečná deterministická deduplikace případných starších kolizí před unikátním indexem
  `WITH ranked AS (
      SELECT id, number, ROW_NUMBER() OVER (PARTITION BY company_id, number ORDER BY created_at, id) AS rn
      FROM purchases
    )
    UPDATE purchases p SET number = p.number || '-DUP' || r.rn
    FROM ranked r WHERE p.id = r.id AND r.rn > 1`,
  `CREATE UNIQUE INDEX IF NOT EXISTS purchases_company_number_idx ON purchases(company_id, number)`,
  `ALTER TABLE cash_vouchers ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active'`,
  `ALTER TABLE cash_vouchers ADD COLUMN IF NOT EXISTS cancelled_at TEXT`,
  `ALTER TABLE cash_vouchers ADD COLUMN IF NOT EXISTS cancel_reason TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE cash_vouchers ADD COLUMN IF NOT EXISTS vat_rate INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE cash_vouchers ADD COLUMN IF NOT EXISTS subtotal_minor BIGINT NOT NULL DEFAULT 0`,
  `ALTER TABLE cash_vouchers ADD COLUMN IF NOT EXISTS vat_minor BIGINT NOT NULL DEFAULT 0`,
  `ALTER TABLE cash_vouchers ADD COLUMN IF NOT EXISTS items_json TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE cash_vouchers ADD COLUMN IF NOT EXISTS exchange_rate TEXT NOT NULL DEFAULT '1'`,
  `ALTER TABLE cash_vouchers ADD COLUMN IF NOT EXISTS exchange_rate_amount INTEGER NOT NULL DEFAULT 1`,
  `WITH ranked AS (
      SELECT id, number, ROW_NUMBER() OVER (PARTITION BY company_id, number ORDER BY created_at, id) AS rn
      FROM cash_vouchers
    )
    UPDATE cash_vouchers c SET number = c.number || '-DUP' || r.rn
    FROM ranked r WHERE c.id = r.id AND r.rn > 1`,
  `CREATE UNIQUE INDEX IF NOT EXISTS cash_vouchers_company_number_idx ON cash_vouchers(company_id, number)`,
  `CREATE TABLE IF NOT EXISTS document_audit_events (
    id TEXT PRIMARY KEY NOT NULL,
    company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    doc_kind TEXT NOT NULL DEFAULT 'invoice',
    document_id TEXT NOT NULL,
    action TEXT NOT NULL,
    actor_user_id TEXT,
    actor_label TEXT NOT NULL DEFAULT 'system',
    reason TEXT NOT NULL DEFAULT '',
    detail_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS doc_audit_company_idx ON document_audit_events(company_id)`,
  `CREATE INDEX IF NOT EXISTS doc_audit_doc_idx ON document_audit_events(company_id, document_id)`,
  `ALTER TABLE document_audit_events ENABLE ROW LEVEL SECURITY`,
  `CREATE TABLE IF NOT EXISTS invoice_advance_deductions (
    id TEXT PRIMARY KEY NOT NULL,
    company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
    source_proforma_id TEXT REFERENCES invoices(id) ON DELETE SET NULL,
    source_tax_document_id TEXT REFERENCES invoices(id) ON DELETE SET NULL,
    source_number TEXT NOT NULL,
    tax_rate INTEGER NOT NULL DEFAULT 21,
    base_minor BIGINT NOT NULL DEFAULT 0,
    vat_minor BIGINT NOT NULL DEFAULT 0,
    total_minor BIGINT NOT NULL DEFAULT 0,
    base_czk_minor BIGINT NOT NULL DEFAULT 0,
    vat_czk_minor BIGINT NOT NULL DEFAULT 0,
    source_date TEXT NOT NULL DEFAULT '',
    was_taxed BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TEXT NOT NULL
  )`,
  `ALTER TABLE invoice_advance_deductions ADD COLUMN IF NOT EXISTS source_date TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE payments ADD COLUMN IF NOT EXISTS purchase_id TEXT REFERENCES purchases(id) ON DELETE SET NULL`,
  `CREATE INDEX IF NOT EXISTS payments_purchase_idx ON payments(company_id, purchase_id) WHERE purchase_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS inv_adv_ded_company_idx ON invoice_advance_deductions(company_id)`,
  `CREATE INDEX IF NOT EXISTS inv_adv_ded_invoice_idx ON invoice_advance_deductions(invoice_id)`,
  `ALTER TABLE invoice_advance_deductions ENABLE ROW LEVEL SECURITY`,
  `CREATE TABLE IF NOT EXISTS cnb_rates (
    id TEXT PRIMARY KEY NOT NULL,
    requested_date TEXT NOT NULL,
    published_date TEXT NOT NULL,
    list_number TEXT NOT NULL DEFAULT '',
    currency TEXT NOT NULL,
    amount INTEGER NOT NULL DEFAULT 1,
    rate TEXT NOT NULL,
    fetched_at TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS cnb_rates_date_currency_idx ON cnb_rates(requested_date, currency)`,
  `ALTER TABLE cnb_rates ENABLE ROW LEVEL SECURITY`,
  `CREATE TABLE IF NOT EXISTS closed_periods (
    id TEXT PRIMARY KEY NOT NULL,
    company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    closed_through_duzp TEXT NOT NULL,
    closed_by TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS closed_periods_company_idx ON closed_periods(company_id)`,
  `ALTER TABLE closed_periods ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS idempotency_key TEXT`,
  `CREATE UNIQUE INDEX IF NOT EXISTS invoices_company_idempotency_idx ON invoices(company_id, idempotency_key) WHERE idempotency_key IS NOT NULL`,
  `ALTER TABLE cash_vouchers ADD COLUMN IF NOT EXISTS is_internal_transfer BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE cash_vouchers ADD COLUMN IF NOT EXISTS exchange_rate_source TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE payments ADD COLUMN IF NOT EXISTS origin_invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL`,
  `ALTER TABLE payments ADD COLUMN IF NOT EXISTS counterparty_snapshot_json TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE invoice_advance_deductions ADD COLUMN IF NOT EXISTS has_historical_czk BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS legacy_paid_minor BIGINT`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS legacy_paid_at TEXT`,
  `UPDATE invoice_advance_deductions d
   SET base_czk_minor = d.base_minor,
       vat_czk_minor = d.vat_minor,
       has_historical_czk = TRUE
   FROM invoices inv
   WHERE d.invoice_id = inv.id
     AND UPPER(COALESCE(inv.currency, 'CZK')) = 'CZK'
     AND (d.has_historical_czk = FALSE OR d.base_czk_minor <> d.base_minor OR d.vat_czk_minor <> d.vat_minor)`,
  `UPDATE invoice_advance_deductions d
   SET has_historical_czk = FALSE
   FROM invoices inv
   WHERE d.invoice_id = inv.id
     AND UPPER(COALESCE(inv.currency, 'CZK')) <> 'CZK'
     AND d.has_historical_czk = TRUE
     AND d.source_tax_document_id IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM invoices td
       WHERE td.id = d.source_tax_document_id
         AND COALESCE(td.exchange_rate_source, '') NOT IN ('manual', 'fixed', 'inherited')
         AND COALESCE(td.exchange_rate_milli, 1000) = 1000
         AND (
           CASE
             WHEN REPLACE(TRIM(COALESCE(td.exchange_rate, '')), ',', '.') ~ '^[0-9]+(\\.[0-9]+)?$'
               THEN REPLACE(TRIM(td.exchange_rate), ',', '.')::numeric
             ELSE NULL
           END IS NULL
           OR CASE
             WHEN REPLACE(TRIM(COALESCE(td.exchange_rate, '')), ',', '.') ~ '^[0-9]+(\\.[0-9]+)?$'
               THEN REPLACE(TRIM(td.exchange_rate), ',', '.')::numeric
             ELSE NULL
           END <= 0
           OR (
             CASE
               WHEN REPLACE(TRIM(COALESCE(td.exchange_rate, '')), ',', '.') ~ '^[0-9]+(\\.[0-9]+)?$'
                 THEN REPLACE(TRIM(td.exchange_rate), ',', '.')::numeric
               ELSE NULL
             END = 1
             AND GREATEST(1, COALESCE(td.exchange_rate_amount, 1)) = 1
           )
         )
     )`,
  `UPDATE invoice_advance_deductions d
   SET has_historical_czk = TRUE
   FROM invoices inv
   WHERE d.invoice_id = inv.id
     AND UPPER(COALESCE(inv.currency, 'CZK')) <> 'CZK'
     AND d.has_historical_czk = FALSE
     AND d.source_tax_document_id IS NOT NULL
     AND (d.base_czk_minor <> 0 OR d.vat_czk_minor <> 0)
     AND EXISTS (
       SELECT 1 FROM invoices td
       WHERE td.id = d.source_tax_document_id
         AND (
           (COALESCE(td.exchange_rate_milli, 1000) > 0 AND COALESCE(td.exchange_rate_milli, 1000) <> 1000)
           OR (
             CASE
               WHEN REPLACE(TRIM(COALESCE(td.exchange_rate, '')), ',', '.') ~ '^[0-9]+(\\.[0-9]+)?$'
                 THEN REPLACE(TRIM(td.exchange_rate), ',', '.')::numeric
               ELSE NULL
             END > 0
             AND (
               COALESCE(td.exchange_rate_source, '') IN ('manual', 'fixed', 'inherited')
               OR NOT (
                 CASE
                   WHEN REPLACE(TRIM(COALESCE(td.exchange_rate, '')), ',', '.') ~ '^[0-9]+(\\.[0-9]+)?$'
                     THEN REPLACE(TRIM(td.exchange_rate), ',', '.')::numeric
                   ELSE NULL
                 END = 1
                 AND GREATEST(1, COALESCE(td.exchange_rate_amount, 1)) = 1
               )
             )
           )
         )
     )`,
  `UPDATE invoices
   SET subtotal_czk_minor = 0,
       vat_total_czk_minor = 0,
       total_czk_minor = 0
   WHERE UPPER(COALESCE(currency, 'CZK')) <> 'CZK'
     AND COALESCE(exchange_rate_source, '') NOT IN ('manual', 'fixed', 'inherited')
     AND COALESCE(exchange_rate_milli, 1000) = 1000
     AND (
       CASE
         WHEN REPLACE(TRIM(COALESCE(exchange_rate, '')), ',', '.') ~ '^[0-9]+(\\.[0-9]+)?$'
           THEN REPLACE(TRIM(exchange_rate), ',', '.')::numeric
         ELSE NULL
       END IS NULL
       OR CASE
         WHEN REPLACE(TRIM(COALESCE(exchange_rate, '')), ',', '.') ~ '^[0-9]+(\\.[0-9]+)?$'
           THEN REPLACE(TRIM(exchange_rate), ',', '.')::numeric
         ELSE NULL
       END <= 0
       OR (
         CASE
           WHEN REPLACE(TRIM(COALESCE(exchange_rate, '')), ',', '.') ~ '^[0-9]+(\\.[0-9]+)?$'
             THEN REPLACE(TRIM(exchange_rate), ',', '.')::numeric
           ELSE NULL
         END = 1
         AND GREATEST(1, COALESCE(exchange_rate_amount, 1)) = 1
       )
     )
     AND (subtotal_czk_minor <> 0 OR vat_total_czk_minor <> 0 OR total_czk_minor <> 0)`,
  `ALTER TABLE invoice_advance_deductions ADD COLUMN IF NOT EXISTS target_tax_rate INTEGER`,
  // Oprava nepřesného milli-zaokrouhlení u starších cizoměnových dokladů se sazbou na 100 jednotek (např. HUF) bez zmrazeného rozpisu DPH
  `UPDATE invoices
   SET subtotal_czk_minor = round(subtotal_minor::numeric * REPLACE(TRIM(exchange_rate), ',', '.')::numeric / GREATEST(1, COALESCE(exchange_rate_amount, 1))),
       vat_total_czk_minor = round(vat_total_minor::numeric * REPLACE(TRIM(exchange_rate), ',', '.')::numeric / GREATEST(1, COALESCE(exchange_rate_amount, 1))),
       total_czk_minor = round(total_minor::numeric * REPLACE(TRIM(exchange_rate), ',', '.')::numeric / GREATEST(1, COALESCE(exchange_rate_amount, 1)))
   WHERE UPPER(COALESCE(currency, 'CZK')) <> 'CZK'
     AND GREATEST(1, COALESCE(exchange_rate_amount, 1)) > 1
     AND (vat_breakdown_json IS NULL OR TRIM(vat_breakdown_json) = '')
     AND proforma_deduction_minor = 0
     AND exported_at IS NULL
     AND CASE
       WHEN REPLACE(TRIM(COALESCE(exchange_rate, '')), ',', '.') ~ '^[0-9]+(\\.[0-9]+)?$'
         THEN REPLACE(TRIM(exchange_rate), ',', '.')::numeric
       ELSE NULL
     END > 0`,
  `UPDATE invoices
   SET legacy_paid_minor = 0,
       legacy_paid_at = NULL
   WHERE legacy_paid_minor IS NULL
     AND paid_minor = 0`,
  `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS pending_import_paid_minor BIGINT NOT NULL DEFAULT 0`,
  `ALTER TABLE companies ADD COLUMN IF NOT EXISTS logo_updated_at TEXT`,
  `CREATE TABLE IF NOT EXISTS company_logos (
    company_id TEXT PRIMARY KEY NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    content_base64 TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
];

/**
 * Změny schématu po `BASELINE_VERSION`, každá verze se na databázi provede právě jednou.
 * Novou změnu přidejte jako další verzi; `SCHEMA_VERSION` se zvýší sama. Vydanou verzi už
 * neměňte (hlídá `src/db/__tests__/schema-version.test.ts`).
 */
export const DELTA_MIGRATIONS: Readonly<Record<number, readonly string[]>> = {
  30: [`ALTER TABLE number_sequences ADD COLUMN IF NOT EXISTS pattern TEXT NOT NULL DEFAULT 'yyyy-n'`],
  // Výchozí měna a účet odběratele; nullable, existující kontakty se nemění. Bez nové tabulky (RLS beze změny).
  31: [
    `ALTER TABLE contacts ADD COLUMN IF NOT EXISTS default_currency TEXT`,
    `ALTER TABLE contacts ADD COLUMN IF NOT EXISTS default_bank_account_id TEXT REFERENCES bank_accounts(id) ON DELETE SET NULL`,
  ],
  // Původ volby bankovního účtu na dokladu (explicit | contact | currency | default); NULL u starších dokladů.
  32: [`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS bank_account_source TEXT`],
  // Otisk účtu k původu volby: pozná změnu účtu verzí aplikace, která původ neukládá. NULL u starších dokladů.
  33: [`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS bank_account_source_ref TEXT`],
  // VS zadaný výslovně (platí, jen pokud se rovná variable_symbol); NULL = odvozený nebo starší doklad.
  34: [`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS explicit_variable_symbol TEXT`],
  // Výchozí jazyk dokladů odběratele (cs | en); NULL = čeština. Existující kontakty se nemění.
  35: [`ALTER TABLE contacts ADD COLUMN IF NOT EXISTS default_language TEXT`],
  // Anglické znění zápisu v rejstříku pro anglické doklady; NULL = přeloží se jen ustálené znění.
  36: [`ALTER TABLE companies ADD COLUMN IF NOT EXISTS registry_note_en TEXT`],
  // Systémová věta o vyúčtování zálohy odděleně od poznámky uživatele; NULL = starší doklad má text v note_before.
  37: [`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS settlement_note TEXT`],
  // Členění DPH na položce dokladu a v ceníku, zkratky POHODY podle firmy; NULL = neurčeno (starší doklady).
  // Verze 38 je vyhrazená pro EET (PR #45). Migrátor doplní každou chybějící verzi, na pořadí sloučení nezáleží.
  39: [
    `ALTER TABLE invoice_items ADD COLUMN IF NOT EXISTS vat_classification TEXT`,
    `ALTER TABLE catalog_items ADD COLUMN IF NOT EXISTS vat_classification TEXT`,
    `ALTER TABLE companies ADD COLUMN IF NOT EXISTS pohoda_vat_map_json TEXT`,
  ],
  // EET 2.0: okolnost platby a příznak „podléhá EET“; NULL u existujících úhrad (neposouzeno). Skrytí upozornění v Přehledu.
  38: [
    `ALTER TABLE payments ADD COLUMN IF NOT EXISTS channel TEXT`,
    `ALTER TABLE payments ADD COLUMN IF NOT EXISTS subject_to_eet BOOLEAN`,
    `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS payment_channel TEXT`,
    `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS subject_to_eet BOOLEAN`,
    `ALTER TABLE cash_vouchers ADD COLUMN IF NOT EXISTS subject_to_eet BOOLEAN`,
    `ALTER TABLE user_preferences ADD COLUMN IF NOT EXISTS eet_notice_dismissed_at TEXT`,
    `ALTER TABLE invoice_templates ADD COLUMN IF NOT EXISTS payment_channel TEXT`,
  ],
};

const DELTA_VERSIONS = Object.keys(DELTA_MIGRATIONS).map(Number).sort((a, b) => a - b);

export const SCHEMA_VERSION = Math.max(BASELINE_VERSION, ...DELTA_VERSIONS);

type SqlRunner = Pick<Sql, "unsafe">;

async function appliedVersions(sql: SqlRunner): Promise<Set<number>> {
  const rows = await sql.unsafe("SELECT version FROM manymi_schema_meta");
  return new Set(rows.map((row) => Number(row.version)));
}

const hasBaseline = (applied: Set<number>) => [...applied].some((version) => version >= BASELINE_VERSION);

/**
 * Delta mění tabulky za provozu: čekající DDL zámek blokuje i běžné dotazy, proto se po 5 s
 * vzdá (55P03), vše se vrátí a zkusí to další požadavek.
 */
async function limitMigrationTime(tx: SqlRunner) {
  await tx.unsafe("SET LOCAL lock_timeout = '5s'");
  await tx.unsafe("SET LOCAL statement_timeout = '30s'");
}

async function migrate(sql: Sql): Promise<void> {
  // Rychlá cesta bez DDL zámků. Bez tabulky verzí (42P01) jde o prázdnou databázi.
  const before = await appliedVersions(sql).catch((err) => {
    if (safeDbErrorFields(err).code === "42P01") return new Set<number>();
    throw err;
  });
  // Nestačí nejvyšší verze: nižší číslo se může do kódu dostat později (souběžné větve) a tiše by se přeskočilo.
  if (hasBaseline(before) && DELTA_VERSIONS.every((version) => before.has(version))) return;

  await sql.begin(async (tx) => {
    if (hasBaseline(before)) await limitMigrationTime(tx);
    await tx.unsafe("SELECT pg_advisory_xact_lock(88421019)");
    await tx.unsafe(
      `CREATE TABLE IF NOT EXISTS manymi_schema_meta (
        version INTEGER PRIMARY KEY NOT NULL,
        applied_at TEXT NOT NULL
      )`,
    );
    // Mezitím mohla migraci dokončit jiná instance.
    const applied = await appliedVersions(tx);
    const markApplied = (version: number) =>
      tx.unsafe(
        "INSERT INTO manymi_schema_meta (version, applied_at) VALUES ($1, $2) ON CONFLICT (version) DO NOTHING",
        [version, new Date().toISOString()],
      );

    if (!hasBaseline(applied)) {
      for (const stmt of BOOTSTRAP_STATEMENTS) await tx.unsafe(stmt);
      await markApplied(BASELINE_VERSION);
    }
    for (const version of DELTA_VERSIONS) {
      if (applied.has(version)) continue;
      for (const stmt of DELTA_MIGRATIONS[version]) await tx.unsafe(stmt);
      await markApplied(version);
    }
  });
}

export function ensureDatabaseReady(): Promise<void> {
  if (!globalForDb.__manymiSchemaInit) {
    globalForDb.__manymiSchemaInit = (async () => migrate(getSqlClient()))().catch((err) => {
      globalForDb.__manymiSchemaInit = undefined;
      console.error("Database schema migration failed", {
        targetVersion: SCHEMA_VERSION,
        ...safeDbErrorFields(err),
      });
      throw err;
    });
  }
  return globalForDb.__manymiSchemaInit;
}
