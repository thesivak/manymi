import {
  pgTable,
  text,
  integer,
  bigint,
  boolean,
  uniqueIndex,
  index,
  timestamp,
  jsonb,
} from "drizzle-orm/pg-core";

// ---------------------------------------------------------------------------
// Autentizace (Better Auth) — tabulky žijí ve stejné EU databázi jako data firem.
// Klíče objektu `authSchema` odpovídají názvům modelů Better Auth.
// ---------------------------------------------------------------------------

export const authUsers = pgTable("auth_users", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  // Plugin admin (superadmin): role „admin“ má jen e-mail ze SUPERADMIN_EMAILS (synchronizuje
  // ensureDatabaseReady), blokace uživatele.
  role: text("role"),
  banned: boolean("banned").default(false),
  banReason: text("ban_reason"),
  banExpires: timestamp("ban_expires", { withTimezone: true }),
});

export const authSessions = pgTable(
  "auth_sessions",
  {
    id: text("id").primaryKey(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    token: text("token").notNull().unique(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => authUsers.id, { onDelete: "cascade" }),
    /** Impersonace: ID superadmina, který session vytvořil. */
    impersonatedBy: text("impersonated_by"),
  },
  (table) => [index("auth_sessions_user_idx").on(table.userId)],
);

export const authAccounts = pgTable(
  "auth_accounts",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => authUsers.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("auth_accounts_user_idx").on(table.userId)],
);

export const authVerifications = pgTable(
  "auth_verifications",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("auth_verifications_identifier_idx").on(table.identifier)],
);

export const authRateLimits = pgTable("auth_rate_limits", {
  id: text("id").primaryKey(),
  key: text("key").notNull().unique(),
  count: integer("count").notNull(),
  lastRequest: bigint("last_request", { mode: "number" }).notNull(),
});

// ---------------------------------------------------------------------------
// OAuth 2.1 server pro AI asistenty (MCP): plugin jwt + @better-auth/mcp.
// Názvy vlastností = názvy polí Better Auth; tokeny se ukládají hashované.
// ---------------------------------------------------------------------------

const ts = (name: string) => timestamp(name, { withTimezone: true });

export const authJwks = pgTable("auth_jwks", {
  id: text("id").primaryKey(),
  publicKey: text("public_key").notNull(),
  privateKey: text("private_key").notNull(),
  createdAt: ts("created_at").notNull(),
  expiresAt: ts("expires_at"),
  alg: text("alg"),
  crv: text("crv"),
});

export const oauthClients = pgTable("oauth_clients", {
  id: text("id").primaryKey(),
  clientId: text("client_id").notNull().unique(),
  clientSecret: text("client_secret"),
  clientDiscoveryId: text("client_discovery_id"),
  disabled: boolean("disabled").default(false),
  skipConsent: boolean("skip_consent"),
  enableEndSession: boolean("enable_end_session"),
  subjectType: text("subject_type"),
  scopes: text("scopes").array(),
  clientCredentialsScopes: text("client_credentials_scopes").array(),
  userId: text("user_id").references(() => authUsers.id, { onDelete: "cascade" }),
  createdAt: ts("created_at"),
  updatedAt: ts("updated_at"),
  name: text("name"),
  uri: text("uri"),
  icon: text("icon"),
  contacts: text("contacts").array(),
  tos: text("tos"),
  policy: text("policy"),
  softwareId: text("software_id"),
  softwareVersion: text("software_version"),
  softwareStatement: text("software_statement"),
  redirectUris: text("redirect_uris").array().notNull(),
  postLogoutRedirectUris: text("post_logout_redirect_uris").array(),
  backchannelLogoutUri: text("backchannel_logout_uri"),
  backchannelLogoutSessionRequired: boolean("backchannel_logout_session_required"),
  tokenEndpointAuthMethod: text("token_endpoint_auth_method"),
  applicationType: text("application_type"),
  jwks: text("jwks"),
  jwksUri: text("jwks_uri"),
  grantTypes: text("grant_types").array(),
  responseTypes: text("response_types").array(),
  requirePKCE: boolean("require_pkce"),
  dpopBoundAccessTokens: boolean("dpop_bound_access_tokens").default(false),
  referenceId: text("reference_id"),
  metadata: jsonb("metadata"),
});

export const oauthResources = pgTable("oauth_resources", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull().unique(),
  name: text("name").notNull(),
  accessTokenTtl: integer("access_token_ttl"),
  refreshTokenTtl: integer("refresh_token_ttl"),
  signingAlgorithm: text("signing_algorithm"),
  signingKeyId: text("signing_key_id"),
  allowedScopes: text("allowed_scopes").array(),
  customClaims: jsonb("custom_claims"),
  dpopBoundAccessTokensRequired: boolean("dpop_bound_access_tokens_required").default(false),
  disabled: boolean("disabled").default(false),
  createdAt: ts("created_at"),
  updatedAt: ts("updated_at"),
  policyVersion: integer("policy_version").default(1),
  metadata: jsonb("metadata"),
});

export const oauthClientResources = pgTable(
  "oauth_client_resources",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClients.clientId, { onDelete: "cascade" }),
    resourceId: text("resource_id")
      .notNull()
      .references(() => oauthResources.identifier, { onDelete: "cascade" }),
    metadata: jsonb("metadata"),
    createdAt: ts("created_at"),
  },
  (table) => [uniqueIndex("oauth_client_resources_idx").on(table.clientId, table.resourceId)],
);

export const oauthRefreshTokens = pgTable(
  "oauth_refresh_tokens",
  {
    id: text("id").primaryKey(),
    token: text("token").notNull().unique(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClients.clientId, { onDelete: "cascade" }),
    sessionId: text("session_id").references(() => authSessions.id, { onDelete: "set null" }),
    userId: text("user_id")
      .notNull()
      .references(() => authUsers.id, { onDelete: "cascade" }),
    referenceId: text("reference_id"),
    authorizationCodeId: text("authorization_code_id"),
    resources: text("resources").array(),
    requestedUserInfoClaims: text("requested_user_info_claims").array(),
    expiresAt: ts("expires_at").notNull(),
    createdAt: ts("created_at").notNull(),
    revoked: ts("revoked"),
    rotatedAt: ts("rotated_at"),
    rotationReplayResponse: text("rotation_replay_response"),
    rotationReplayExpiresAt: ts("rotation_replay_expires_at"),
    authTime: ts("auth_time"),
    confirmation: jsonb("confirmation"),
    scopes: text("scopes").array().notNull(),
  },
  (table) => [index("oauth_refresh_tokens_user_idx").on(table.userId)],
);

export const oauthAccessTokens = pgTable(
  "oauth_access_tokens",
  {
    id: text("id").primaryKey(),
    token: text("token").notNull().unique(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClients.clientId, { onDelete: "cascade" }),
    sessionId: text("session_id").references(() => authSessions.id, { onDelete: "set null" }),
    userId: text("user_id").references(() => authUsers.id, { onDelete: "cascade" }),
    referenceId: text("reference_id"),
    authorizationCodeId: text("authorization_code_id"),
    resources: text("resources").array(),
    requestedUserInfoClaims: text("requested_user_info_claims").array(),
    refreshId: text("refresh_id").references(() => oauthRefreshTokens.id, { onDelete: "cascade" }),
    expiresAt: ts("expires_at").notNull(),
    createdAt: ts("created_at").notNull(),
    revoked: ts("revoked"),
    confirmation: jsonb("confirmation"),
    scopes: text("scopes").array().notNull(),
  },
  (table) => [index("oauth_access_tokens_user_idx").on(table.userId)],
);

export const oauthConsents = pgTable(
  "oauth_consents",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClients.clientId, { onDelete: "cascade" }),
    userId: text("user_id").references(() => authUsers.id, { onDelete: "cascade" }),
    referenceId: text("reference_id"),
    resources: text("resources").array(),
    requestedUserInfoClaims: text("requested_user_info_claims").array(),
    scopes: text("scopes").array().notNull(),
    createdAt: ts("created_at").notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (table) => [index("oauth_consents_user_idx").on(table.userId)],
);

/** Auditní záznam akcí superadmina (impersonace, blokace). */
export const adminAuditLog = pgTable(
  "admin_audit_log",
  {
    id: text("id").primaryKey(),
    adminUserId: text("admin_user_id").notNull(),
    adminEmail: text("admin_email").notNull(),
    action: text("action").notNull(), // impersonate_start | impersonate_stop | ban | unban
    targetUserId: text("target_user_id"),
    targetEmail: text("target_email"),
    reason: text("reason"),
    ipAddress: text("ip_address"),
    createdAt: ts("created_at").notNull(),
  },
  (table) => [index("admin_audit_log_created_idx").on(table.createdAt)],
);

/**
 * Firma vybraná v aktuálním OAuth toku (stránka /oauth/firma), vázaná na konkrétní
 * přihlašovací session — nezávislá na „aktivní firmě“ v aplikaci, kterou lze přepnout
 * v jiné záložce. Používá ji stránka souhlasu i consentReferenceId (claim tokenu).
 */
export const oauthCompanySelections = pgTable("oauth_company_selections", {
  sessionId: text("session_id")
    .primaryKey()
    .references(() => authSessions.id, { onDelete: "cascade" }),
  userId: text("user_id")
    .notNull()
    .references(() => authUsers.id, { onDelete: "cascade" }),
  companyId: text("company_id").notNull(),
  selectedAt: ts("selected_at").notNull(),
});

export const oauthClientAssertions = pgTable("oauth_client_assertions", {
  id: text("id").primaryKey(),
  expiresAt: ts("expires_at").notNull(),
});

export const authSchema = {
  user: authUsers,
  session: authSessions,
  account: authAccounts,
  verification: authVerifications,
  rateLimit: authRateLimits,
  jwks: authJwks,
  oauthClient: oauthClients,
  oauthResource: oauthResources,
  oauthClientResource: oauthClientResources,
  oauthRefreshToken: oauthRefreshTokens,
  oauthAccessToken: oauthAccessTokens,
  oauthConsent: oauthConsents,
  oauthClientAssertion: oauthClientAssertions,
};

/**
 * Waitlist uzavřené bety (formulář na manymi.cz/waitlist). Pozvání v Nastavení → Waitlist
 * nastaví invited_at a e-mail smí do aplikace; nepozvané záznamy se mažou po 12 měsících.
 */
export const waitlistEntries = pgTable(
  "waitlist_entries",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    name: text("name"),
    company: text("company"),
    createdAt: text("created_at").notNull(),
    /** Kdy provozovatel poslal pozvánku; pozvaný e-mail smí do aplikace (viz hasAccess). */
    invitedAt: text("invited_at"),
  },
  (table) => [uniqueIndex("waitlist_entries_email_idx").on(table.email)],
);

/**
 * Doklad o přijetí právních dokumentů (obchodní podmínky + DPA + zásady).
 * Záměrně bez cizího klíče na uživatele: záznam slouží jako důkaz
 * i po zrušení účtu (viz Zásady zpracování osobních údajů).
 */
export const legalAcceptances = pgTable(
  "legal_acceptances",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    email: text("email").notNull(),
    documentsVersion: text("documents_version").notNull(),
    method: text("method").notNull(), // signup | prompt
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    acceptedAt: text("accepted_at").notNull(),
  },
  (table) => [index("legal_acceptances_user_idx").on(table.userId, table.documentsVersion)],
);

export const userPreferences = pgTable("user_preferences", {
  userId: text("clerk_user_id").primaryKey(),
  activeCompanyId: text("active_company_id"),
  /** Uživatel skryl upozornění na EET v Přehledu. */
  eetNoticeDismissedAt: text("eet_notice_dismissed_at"),
  updatedAt: text("updated_at").notNull(),
});

export const companies = pgTable("companies", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  ico: text("ico").notNull().default(""),
  dic: text("dic").notNull().default(""),
  vatPayer: boolean("vat_payer").notNull().default(true),
  /** Režim plátcovství DPH: vat_payer | identified_person | non_vat_payer */
  vatStatus: text("vat_status").notNull().default("vat_payer"),
  vatPeriod: text("vat_period").notNull().default("monthly"),
  street: text("street").notNull().default(""),
  city: text("city").notNull().default(""),
  zip: text("zip").notNull().default(""),
  country: text("country").notNull().default("Česká republika"),
  email: text("email").notNull().default(""),
  phone: text("phone").notNull().default(""),
  web: text("web").notNull().default(""),
  registryNote: text("registry_note").notNull().default(""),
  /** Anglické znění zápisu v rejstříku (patička anglických dokladů). */
  registryNoteEn: text("registry_note_en"),
  defaultDueDays: integer("default_due_days").notNull().default(14),
  defaultVatRate: integer("default_vat_rate").notNull().default(21),
  defaultCurrency: text("default_currency").notNull().default("CZK"),
  defaultRounding: boolean("default_rounding").notNull().default(false),
  /** Zkratky členění DPH v POHODĚ podle kódu (JSON); NULL = předvyplněné zkratky. */
  pohodaVatMapJson: text("pohoda_vat_map_json"),
  defaultPriceType: text("default_price_type").notNull().default("without_vat"),
  defaultPrintLang: text("default_print_lang").notNull().default("cs"),
  defaultNoteBefore: text("default_note_before").notNull().default(""),
  defaultNoteAfter: text("default_note_after").notNull().default(""),
  accountantEmail: text("accountant_email").notNull().default(""),
  reminderEnabled: boolean("reminder_enabled").notNull().default(false),
  reminderDaysAfter: integer("reminder_days_after").notNull().default(7),
  thankYouEnabled: boolean("thank_you_enabled").notNull().default(false),
  emailTemplatesJson: text("email_templates_json").notNull().default("{}"),
  annualPlanMinor: bigint("annual_plan_minor", { mode: "number" })
    .notNull()
    .default(450000000),
  /** Čas posledního nahrání loga (null = firma logo nemá); slouží i k cache-bustingu URL. */
  logoUpdatedAt: text("logo_updated_at"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

/** Logo firmy (PNG/JPEG) — v DB jako base64 kvůli EU rezidenci dat, odděleně od `companies`. */
export const companyLogos = pgTable("company_logos", {
  companyId: text("company_id")
    .primaryKey()
    .references(() => companies.id, { onDelete: "cascade" }),
  mimeType: text("mime_type").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  contentBase64: text("content_base64").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const companyMemberships = pgTable(
  "company_memberships",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    userId: text("clerk_user_id").notNull(),
    role: text("role").notNull().default("owner"), // owner | accountant
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("company_memberships_company_user_idx").on(
      table.companyId,
      table.userId,
    ),
    index("company_memberships_user_idx").on(table.userId),
  ],
);

export const companyInvitations = pgTable(
  "company_invitations",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    role: text("role").notNull().default("accountant"),
    status: text("status").notNull().default("pending"), // pending | accepted
    createdAt: text("created_at").notNull(),
  },
  (table) => [index("company_invitations_company_idx").on(table.companyId)],
);

export const bankAccounts = pgTable(
  "bank_accounts",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    accountNumber: text("account_number").notNull(),
    bankCode: text("bank_code").notNull().default(""),
    iban: text("iban").notNull().default(""),
    swift: text("swift").notNull().default(""),
    currency: text("currency").notNull().default("CZK"),
    isDefault: boolean("is_default").notNull().default(false),
    createdAt: text("created_at").notNull(),
  },
  (table) => [index("bank_accounts_company_idx").on(table.companyId)],
);

export const numberSequences = pgTable(
  "number_sequences",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    docType: text("doc_type").notNull().default("invoice"), // invoice | proforma | tax_document | credit_note | quote | sales_receipt | received_invoice
    name: text("name").notNull(),
    prefix: text("prefix").notNull().default(""),
    separator: text("separator").notNull().default("-"),
    year: integer("year").notNull(),
    nextNumber: integer("next_number").notNull().default(1),
    padding: integer("padding").notNull().default(4),
    pattern: text("pattern").notNull().default("yyyy-n"), // yyyy-n | yy-n | n-yyyy | n-yy | n
    isDefault: boolean("is_default").notNull().default(false),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("number_sequences_unique_idx").on(
      table.companyId,
      table.docType,
      table.prefix,
      table.year,
    ),
  ],
);

export const contacts = pgTable(
  "contacts",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    ico: text("ico").notNull().default(""),
    dic: text("dic").notNull().default(""),
    vatPayer: boolean("vat_payer").notNull().default(false),
    street: text("street").notNull().default(""),
    city: text("city").notNull().default(""),
    zip: text("zip").notNull().default(""),
    country: text("country").notNull().default("Česká republika"),
    email: text("email").notNull().default(""),
    phone: text("phone").notNull().default(""),
    web: text("web").notNull().default(""),
    contactPerson: text("contact_person").notNull().default(""),
    bankAccount: text("bank_account").notNull().default(""),
    deliveryAddress: text("delivery_address").notNull().default(""),
    defaultDueDays: integer("default_due_days"),
    defaultDiscountPercent: integer("default_discount_percent").notNull().default(0),
    /** Výchozí měna dokladů pro odběratele (ISO 4217); null = měna firmy / CZK. */
    defaultCurrency: text("default_currency"),
    /** Výchozí účet firmy, na který odběratel platí; null = podle měny dokladu / výchozí účet. */
    defaultBankAccountId: text("default_bank_account_id").references(() => bankAccounts.id, {
      onDelete: "set null",
    }),
    /** Výchozí jazyk dokladů pro odběratele (cs | en); null = čeština. */
    defaultLanguage: text("default_language"),
    note: text("note").notNull().default(""),
    aresVerifiedAt: text("ares_verified_at"),
    adisVerifiedAt: text("adis_verified_at"),
    unreliableVatPayer: boolean("unreliable_vat_payer"),
    publishedBankAccountsJson: text("published_bank_accounts_json").notNull().default("[]"),
    viesVerifiedAt: text("vies_verified_at"),
    viesConsultationNumber: text("vies_consultation_number"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("contacts_company_idx").on(table.companyId),
    index("contacts_ico_idx").on(table.companyId, table.ico),
  ],
);

export const invoices = pgTable(
  "invoices",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    sequenceId: text("sequence_id").references(() => numberSequences.id, {
      onDelete: "set null",
    }),
    contactId: text("contact_id").references(() => contacts.id, {
      onDelete: "set null",
    }),
    docType: text("doc_type").notNull().default("invoice"), // invoice | proforma | tax_document | credit_note | debit_note | quote | sales_receipt
    number: text("number").notNull(),
    status: text("status").notNull().default("draft"), // draft | issued | cancelled
    quoteStatus: text("quote_status").notNull().default("open"), // open | accepted | rejected | converted
    description: text("description").notNull().default(""),
    issueDate: text("issue_date").notNull(),
    duzp: text("duzp").notNull(),
    dueDate: text("due_date").notNull(),
    paymentMethod: text("payment_method").notNull().default("bank_transfer"),
    /** Okolnost platby prodejky (terminal | online | on_site), viz lib/domain/eet.ts. */
    paymentChannel: text("payment_channel"),
    /** Prodejka podléhá EET? Jen prodejky (uhrazené vystavením); ostatní doklady mají příznak na úhradě. NULL = neposouzeno. */
    subjectToEet: boolean("subject_to_eet"),
    variableSymbol: text("variable_symbol").notNull().default(""),
    constantSymbol: text("constant_symbol").notNull().default(""),
    specificSymbol: text("specific_symbol").notNull().default(""),
    orderNumber: text("order_number").notNull().default(""),
    discountPercent: integer("discount_percent").notNull().default(0),
    currency: text("currency").notNull().default("CZK"),
    exchangeRateMilli: bigint("exchange_rate_milli", { mode: "number" })
      .notNull()
      .default(1000),
    /** Přesný kurz ČNB/ECB jako desetinný řetězec (např. "25.125" nebo "6.234" pro 100 HUF). */
    exchangeRate: text("exchange_rate").notNull().default("1"),
    /** Množství cizí měny v kurzu (např. 1 pro EUR, 100 pro HUF/JPY). */
    exchangeRateAmount: integer("exchange_rate_amount").notNull().default(1),
    /** Datum kurzovního lístku (ISO YYYY-MM-DD). */
    exchangeRateDate: text("exchange_rate_date"),
    /** Zdroj kurzu: cnb | ecb | fixed | manual | inherited */
    exchangeRateSource: text("exchange_rate_source").notNull().default("cnb"),
    printLanguage: text("print_language").notNull().default("cs"), // cs | en
    priceType: text("price_type").notNull().default("without_vat"), // without_vat | with_vat
    vatMode: text("vat_mode").notNull().default("standard"), // standard | reverse_charge | non_vat (odvozené zpětně kompatibilní)
    /** Zákonný daňový režim: domestic | domestic_rc_92a | eu_service_rc | eu_goods_exempt | export_goods_exempt | third_country_service | exempt_without_credit | non_vat */
    vatRegime: text("vat_regime").notNull().default("domestic"),
    /** Kód předmětu plnění pro tuzemské PDP (§ 92a–92g ZDPH). */
    pdpCode: text("pdp_code").notNull().default(""),
    /** Zákonná doložka zmrazená v době vystavení (např. „Daň odvede zákazník“). */
    vatClause: text("vat_clause").notNull().default(""),
    roundToWhole: boolean("round_to_whole").notNull().default(false),
    showQr: boolean("show_qr").notNull().default(true),
    noteBefore: text("note_before").notNull().default(""),
    /** Příznak: větu o vyúčtování zálohy skládá aplikace při tisku z odpočtů (`loadSettlementNote`), obsah se netiskne; NULL = nejde o vyúčtování, nebo starší doklad. */
    settlementNote: text("settlement_note"),
    noteAfter: text("note_after").notNull().default(""),
    internalNote: text("internal_note").notNull().default(""),
    tagsJson: text("tags_json").notNull().default("[]"),
    relatedDocumentId: text("related_document_id"),
    /** Pro daňový doklad k přijaté platbě: odkaz na konkrétní přijatou platbu (prevence duplicity). */
    sourcePaymentId: text("source_payment_id"),
    /** Strukturované údaje opravného daňového dokladu (§ 42–45 ZDPH). */
    originalDocumentNumber: text("original_document_number").notNull().default(""),
    originalDuzp: text("original_duzp"),
    correctionReason: text("correction_reason").notNull().default(""),
    correctionType: text("correction_type").notNull().default(""), // base_42 | tax_43 | ""
    proformaDeductionMinor: bigint("proforma_deduction_minor", { mode: "number" })
      .notNull()
      .default(0),
    recurringId: text("recurring_id"),
    exportedAt: text("exported_at"),
    sentAt: text("sent_at"),
    cancelledAt: text("cancelled_at"),
    cancelReason: text("cancel_reason").notNull().default(""),
    supplierSnapshotJson: text("supplier_snapshot_json").notNull(),
    customerSnapshotJson: text("customer_snapshot_json").notNull(),
    bankSnapshotJson: text("bank_snapshot_json").notNull(),
    /** Původ účtu na dokladu: explicit | contact | currency | default (null = starší doklad). */
    bankAccountSource: text("bank_account_source"),
    /** Otisk účtu (IBAN / číslo), ke kterému se `bank_account_source` zapsal; viz trustedBankAccountSource. */
    bankAccountSourceRef: text("bank_account_source_ref"),
    /** VS zadaný výslovně; platí jen při shodě s `variableSymbol` (jinak VS mezitím změnila starší verze aplikace). */
    explicitVariableSymbol: text("explicit_variable_symbol"),
    subtotalMinor: bigint("subtotal_minor", { mode: "number" }).notNull().default(0),
    vatTotalMinor: bigint("vat_total_minor", { mode: "number" }).notNull().default(0),
    roundingMinor: bigint("rounding_minor", { mode: "number" }).notNull().default(0),
    totalMinor: bigint("total_minor", { mode: "number" }).notNull().default(0),
    subtotalCzkMinor: bigint("subtotal_czk_minor", { mode: "number" }).notNull().default(0),
    vatTotalCzkMinor: bigint("vat_total_czk_minor", { mode: "number" }).notNull().default(0),
    totalCzkMinor: bigint("total_czk_minor", { mode: "number" }).notNull().default(0),
    /** Neměnný rozpis DPH po sazbách (v měně dokladu i v Kč, včetně odpočtu zdaněných záloh § 37a). */
    vatBreakdownJson: text("vat_breakdown_json"),
    paidMinor: bigint("paid_minor", { mode: "number" }).notNull().default(0),
    /** Nezávisle evidovaný nealokovaný historický zůstatek úhrad (např. bez řádků v `payments`) a jeho datum. */
    legacyPaidMinor: bigint("legacy_paid_minor", { mode: "number" }),
    legacyPaidAt: text("legacy_paid_at"),
    /** Část `paidMinor` importovaná v 1. fázi (`importPayments: false`), kterou ještě může pohltit 2. fáze importu plateb. */
    pendingImportPaidMinor: bigint("pending_import_paid_minor", { mode: "number" })
      .notNull()
      .default(0),
    spaydString: text("spayd_string").notNull().default(""),
    /** Klientský idempotency klíč pro prevenci duplicitního vystavení při dvojkliku / síťovém retry. */
    idempotencyKey: text("idempotency_key"),
    issuedAt: text("issued_at"),
    paidAt: text("paid_at"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("invoices_company_doctype_number_idx").on(
      table.companyId,
      table.docType,
      table.number,
    ),
    index("invoices_company_issue_idx").on(table.companyId, table.issueDate),
    index("invoices_company_duzp_idx").on(table.companyId, table.duzp),
    index("invoices_contact_idx").on(table.contactId),
  ],
);

export const invoiceItems = pgTable(
  "invoice_items",
  {
    id: text("id").primaryKey(),
    invoiceId: text("invoice_id")
      .notNull()
      .references(() => invoices.id, { onDelete: "cascade" }),
    position: integer("position").notNull().default(0),
    description: text("description").notNull(),
    quantityMilli: bigint("quantity_milli", { mode: "number" }).notNull().default(1000),
    unit: text("unit").notNull().default("ks"),
    unitPriceMinor: bigint("unit_price_minor", { mode: "number" }).notNull().default(0),
    priceType: text("price_type").notNull().default("without_vat"),
    catalogItemId: text("catalog_item_id"),
    vatRate: integer("vat_rate").notNull().default(21),
    /** Řádková daňová kategorie: standard | exempt_books_71i | exempt_without_credit | domestic_rc_92a | eu_service_rc | eu_goods_exempt | export_goods_exempt | third_country_service | out_of_scope | non_vat */
    taxCategory: text("tax_category").notNull().default("standard"),
    pdpCode: text("pdp_code").notNull().default(""),
    /** Členění DPH (kód prodeje, viz domain/vat-classification.ts). NULL = neurčeno; na konceptu = určí se při vystavení. */
    vatClassification: text("vat_classification"),
    subtotalMinor: bigint("subtotal_minor", { mode: "number" }).notNull().default(0),
    vatMinor: bigint("vat_minor", { mode: "number" }).notNull().default(0),
    totalMinor: bigint("total_minor", { mode: "number" }).notNull().default(0),
  },
  (table) => [index("invoice_items_invoice_idx").on(table.invoiceId)],
);

export const documentAttachments = pgTable(
  "document_attachments",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    ownerType: text("owner_type").notNull().default("invoice"), // invoice | purchase
    ownerId: text("owner_id").notNull(),
    filename: text("filename").notNull(),
    mimeType: text("mime_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    contentBase64: text("content_base64").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [index("doc_attachments_owner_idx").on(table.ownerType, table.ownerId)],
);

export const invoiceTemplates = pgTable(
  "invoice_templates",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    docType: text("doc_type").notNull().default("invoice"),
    contactId: text("contact_id").references(() => contacts.id, { onDelete: "set null" }),
    customerSnapshotJson: text("customer_snapshot_json").notNull().default("{}"),
    description: text("description").notNull().default(""),
    dueDays: integer("due_days").notNull().default(14),
    paymentMethod: text("payment_method").notNull().default("bank_transfer"),
    /** Okolnost platby prodejky (terminal | online | on_site); volba EET se do šablony neukládá. */
    paymentChannel: text("payment_channel"),
    currency: text("currency").notNull().default("CZK"),
    vatMode: text("vat_mode").notNull().default("standard"),
    priceType: text("price_type").notNull().default("without_vat"),
    discountPercent: integer("discount_percent").notNull().default(0),
    itemsJson: text("items_json").notNull().default("[]"),
    noteBefore: text("note_before").notNull().default(""),
    noteAfter: text("note_after").notNull().default(""),
    createdAt: text("created_at").notNull(),
  },
  (table) => [index("invoice_templates_company_idx").on(table.companyId)],
);

export const recurringInvoices = pgTable(
  "recurring_invoices",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    docType: text("doc_type").notNull().default("invoice"),
    sequenceId: text("sequence_id"),
    contactId: text("contact_id").references(() => contacts.id, { onDelete: "set null" }),
    customerSnapshotJson: text("customer_snapshot_json").notNull().default("{}"),
    orderNumber: text("order_number").notNull().default(""),
    description: text("description").notNull().default(""),
    frequency: text("frequency").notNull().default("monthly"), // daily | weekly | monthly | quarterly | yearly
    intervalCount: integer("interval_count").notNull().default(1),
    startDate: text("start_date").notNull(),
    nextRunDate: text("next_run_date").notNull(),
    issueLastDayOfMonth: boolean("issue_last_day_of_month").notNull().default(false),
    endMode: text("end_mode").notNull().default("never"), // never | after_date | after_count
    endDate: text("end_date"),
    maxOccurrences: integer("max_occurrences"),
    issuedCount: integer("issued_count").notNull().default(0),
    duzpMode: text("duzp_mode").notNull().default("issue_date"), // issue_date | last_day_of_month
    dueDays: integer("due_days").notNull().default(14),
    paymentMethod: text("payment_method").notNull().default("bank_transfer"),
    bankAccountId: text("bank_account_id"),
    constantSymbol: text("constant_symbol").notNull().default("0308"),
    currency: text("currency").notNull().default("CZK"),
    vatMode: text("vat_mode").notNull().default("standard"),
    vatRegime: text("vat_regime").notNull().default("domestic"),
    pdpCode: text("pdp_code").notNull().default(""),
    priceType: text("price_type").notNull().default("without_vat"),
    printLanguage: text("print_language").notNull().default("cs"),
    discountPercent: integer("discount_percent").notNull().default(0),
    itemsJson: text("items_json").notNull().default("[]"),
    noteBefore: text("note_before").notNull().default(""),
    noteAfter: text("note_after").notNull().default(""),
    internalNote: text("internal_note").notNull().default(""),
    tagsJson: text("tags_json").notNull().default("[]"),
    sendEmail: boolean("send_email").notNull().default(false),
    sendCopyToSelf: boolean("send_copy_to_self").notNull().default(false),
    sendToAccountant: boolean("send_to_accountant").notNull().default(false),
    sendToOtherEmails: text("send_to_other_emails").notNull().default(""),
    active: boolean("active").notNull().default(true),
    lastRunAt: text("last_run_at"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [index("recurring_invoices_company_idx").on(table.companyId)],
);

export const emailLogs = pgTable(
  "email_logs",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    documentId: text("document_id"),
    documentNumber: text("document_number").notNull().default(""),
    kind: text("kind").notNull().default("invoice"), // invoice | reminder | thank_you | quote | accountant
    recipientEmail: text("recipient_email").notNull(),
    subject: text("subject").notNull(),
    body: text("body").notNull(),
    status: text("status").notNull().default("sent"),
    sentAt: text("sent_at").notNull(),
  },
  (table) => [index("email_logs_company_idx").on(table.companyId)],
);

export const purchases = pgTable(
  "purchases",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    docType: text("doc_type").notNull().default("received_invoice"), // received_invoice | receipt
    number: text("number").notNull(),
    externalNumber: text("external_number").notNull().default(""),
    supplierId: text("supplier_id").references(() => contacts.id, { onDelete: "set null" }),
    supplierSnapshotJson: text("supplier_snapshot_json").notNull(),
    description: text("description").notNull().default(""),
    receivedDate: text("received_date").notNull(),
    issueDate: text("issue_date").notNull(),
    duzp: text("duzp").notNull(),
    dueDate: text("due_date").notNull(),
    variableSymbol: text("variable_symbol").notNull().default(""),
    paymentMethod: text("payment_method").notNull().default("bank_transfer"),
    currency: text("currency").notNull().default("CZK"),
    exchangeRate: text("exchange_rate").notNull().default("1"),
    exchangeRateAmount: integer("exchange_rate_amount").notNull().default(1),
    exchangeRateDate: text("exchange_rate_date"),
    exchangeRateSource: text("exchange_rate_source").notNull().default(""),
    vatMode: text("vat_mode").notNull().default("standard"),
    vatRegime: text("vat_regime").notNull().default("domestic"),
    status: text("status").notNull().default("active"), // active | cancelled
    cancelledAt: text("cancelled_at"),
    cancelReason: text("cancel_reason").notNull().default(""),
    subtotalMinor: bigint("subtotal_minor", { mode: "number" }).notNull().default(0),
    vatTotalMinor: bigint("vat_total_minor", { mode: "number" }).notNull().default(0),
    totalMinor: bigint("total_minor", { mode: "number" }).notNull().default(0),
    subtotalCzkMinor: bigint("subtotal_czk_minor", { mode: "number" }).notNull().default(0),
    vatTotalCzkMinor: bigint("vat_total_czk_minor", { mode: "number" }).notNull().default(0),
    totalCzkMinor: bigint("total_czk_minor", { mode: "number" }).notNull().default(0),
    paidMinor: bigint("paid_minor", { mode: "number" }).notNull().default(0),
    paidAt: text("paid_at"),
    itemsJson: text("items_json").notNull().default("[]"),
    note: text("note").notNull().default(""),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("purchases_company_idx").on(table.companyId),
    uniqueIndex("purchases_company_number_idx").on(table.companyId, table.number),
  ],
);

export const inboxItems = pgTable(
  "inbox_items",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    filename: text("filename").notNull(),
    mimeType: text("mime_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    contentBase64: text("content_base64").notNull(),
    status: text("status").notNull().default("pending"), // pending | processed
    extractedJson: text("extracted_json").notNull().default("{}"),
    convertedPurchaseId: text("converted_purchase_id"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [index("inbox_items_company_idx").on(table.companyId)],
);

export const catalogItems = pgTable(
  "catalog_items",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    sku: text("sku").notNull().default(""),
    ean: text("ean").notNull().default(""),
    unit: text("unit").notNull().default("ks"),
    unitPriceMinor: bigint("unit_price_minor", { mode: "number" }).notNull().default(0),
    priceType: text("price_type").notNull().default("without_vat"),
    vatRate: integer("vat_rate").notNull().default(21),
    /** Výchozí členění DPH při prodeji; NULL = podle daňového režimu dokladu. */
    vatClassification: text("vat_classification"),
    currency: text("currency").notNull().default("CZK"),
    trackStock: boolean("track_stock").notNull().default(false),
    stockQuantityMilli: bigint("stock_quantity_milli", { mode: "number" })
      .notNull()
      .default(0),
    note: text("note").notNull().default(""),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [index("catalog_items_company_idx").on(table.companyId)],
);

export const stockMovements = pgTable(
  "stock_movements",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    catalogItemId: text("catalog_item_id")
      .notNull()
      .references(() => catalogItems.id, { onDelete: "cascade" }),
    direction: text("direction").notNull().default("in"), // in | out
    quantityMilli: bigint("quantity_milli", { mode: "number" }).notNull(),
    unitPriceMinor: bigint("unit_price_minor", { mode: "number" }).notNull().default(0),
    sourceDocType: text("source_doc_type").notNull().default("manual"),
    sourceDocId: text("source_doc_id"),
    note: text("note").notNull().default(""),
    movedAt: text("moved_at").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [index("stock_movements_company_idx").on(table.companyId)],
);

export const payments = pgTable(
  "payments",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    direction: text("direction").notNull().default("in"), // in (sales) | out (purchases)
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    currency: text("currency").notNull().default("CZK"),
    paidAt: text("paid_at").notNull(),
    method: text("method").notNull().default("bank_transfer"),
    /** Okolnost platby (terminal | online | on_site); NULL = běžný převod, hotovost, neurčeno. Viz lib/domain/eet.ts. */
    channel: text("channel"),
    /** Úhrada podléhá EET? NULL = neposouzeno (starší a importované úhrady, platby dodavatelům). */
    subjectToEet: boolean("subject_to_eet"),
    variableSymbol: text("variable_symbol").notNull().default(""),
    purchaseId: text("purchase_id").references(() => purchases.id, {
      onDelete: "set null",
    }),
    originInvoiceId: text("origin_invoice_id").references(() => invoices.id, {
      onDelete: "set null",
    }),
    counterpartySnapshotJson: text("counterparty_snapshot_json").notNull().default(""),
    note: text("note").notNull().default(""),
    createdAt: text("created_at").notNull(),
  },
  (table) => [index("payments_company_idx").on(table.companyId)],
);

export const paymentAllocations = pgTable(
  "payment_allocations",
  {
    id: text("id").primaryKey(),
    paymentId: text("payment_id")
      .notNull()
      .references(() => payments.id, { onDelete: "cascade" }),
    invoiceId: text("invoice_id")
      .notNull()
      .references(() => invoices.id, { onDelete: "cascade" }),
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("payment_allocations_invoice_idx").on(table.invoiceId),
    index("payment_allocations_payment_idx").on(table.paymentId),
  ],
);

export const bankTransactions = pgTable(
  "bank_transactions",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    bankAccountId: text("bank_account_id").references(() => bankAccounts.id, {
      onDelete: "set null",
    }),
    direction: text("direction").notNull().default("credit"), // credit | debit
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    currency: text("currency").notNull().default("CZK"),
    bookedAt: text("booked_at").notNull(),
    counterpartyName: text("counterparty_name").notNull().default(""),
    counterpartyAccount: text("counterparty_account").notNull().default(""),
    variableSymbol: text("variable_symbol").notNull().default(""),
    note: text("note").notNull().default(""),
    manualOnly: boolean("manual_only").notNull().default(false),
    possibleDuplicate: boolean("possible_duplicate").notNull().default(false),
    importKey: text("import_key"),
    sourceKey: text("source_key"),
    source: text("source").notNull().default("manual"),
    matchStatus: text("match_status").notNull().default("unmatched"), // unmatched | matched | ignored
    matchedInvoiceId: text("matched_invoice_id").references(() => invoices.id, {
      onDelete: "set null",
    }),
    matchedPurchaseId: text("matched_purchase_id").references(() => purchases.id, {
      onDelete: "set null",
    }),
    paymentId: text("payment_id").references(() => payments.id, {
      onDelete: "set null",
    }),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("bank_transactions_company_idx").on(table.companyId),
    uniqueIndex("bank_transactions_import_idx").on(table.companyId, table.importKey),
    uniqueIndex("bank_transactions_source_idx").on(table.companyId, table.sourceKey),
  ],
);

/** Ingestion identities survive transaction deletion, preventing replay after cleanup. */
export const bankImportReceipts = pgTable("bank_import_receipts", {
  id: text("id").primaryKey(),
  companyId: text("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  identityKey: text("identity_key").notNull(),
  fingerprint: text("fingerprint").notNull(),
  coreKey: text("core_key").notNull(),
  counterpartyAccount: text("counterparty_account").notNull(),
  transactionId: text("transaction_id").notNull(),
  createdAt: text("created_at").notNull(),
}, (table) => [
  uniqueIndex("bank_import_receipts_identity_idx").on(table.companyId, table.identityKey),
  index("bank_import_receipts_core_idx").on(table.companyId, table.coreKey),
]);

/** Immutable snapshots survive unlinking/deleting a movement or payment. */
export const bankAuditEvents = pgTable("bank_audit_events", {
  id: text("id").primaryKey(),
  companyId: text("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  transactionId: text("transaction_id").notNull(),
  action: text("action").notNull(),
  actor: text("actor").notNull(),
  detailJson: text("detail_json").notNull(),
  createdAt: text("created_at").notNull(),
}, (table) => [index("bank_audit_company_idx").on(table.companyId)]);

export const cashRegisters = pgTable(
  "cash_registers",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    currency: text("currency").notNull().default("CZK"),
    initialBalanceMinor: bigint("initial_balance_minor", { mode: "number" })
      .notNull()
      .default(0),
    isDefault: boolean("is_default").notNull().default(false),
    createdAt: text("created_at").notNull(),
  },
  (table) => [index("cash_registers_company_idx").on(table.companyId)],
);

export const cashVouchers = pgTable(
  "cash_vouchers",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    cashRegisterId: text("cash_register_id")
      .notNull()
      .references(() => cashRegisters.id, { onDelete: "cascade" }),
    number: text("number").notNull(),
    direction: text("direction").notNull().default("in"), // in | out
    status: text("status").notNull().default("active"), // active | cancelled
    cancelledAt: text("cancelled_at"),
    cancelReason: text("cancel_reason").notNull().default(""),
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    vatRate: integer("vat_rate").notNull().default(0),
    subtotalMinor: bigint("subtotal_minor", { mode: "number" }).notNull().default(0),
    vatMinor: bigint("vat_minor", { mode: "number" }).notNull().default(0),
    itemsJson: text("items_json").notNull().default(""),
    currency: text("currency").notNull().default("CZK"),
    exchangeRate: text("exchange_rate").notNull().default("1"),
    exchangeRateAmount: integer("exchange_rate_amount").notNull().default(1),
    exchangeRateSource: text("exchange_rate_source").notNull().default(""),
    issuedAt: text("issued_at").notNull(),
    counterpartyName: text("counterparty_name").notNull().default(""),
    description: text("description").notNull().default(""),
    isInternalTransfer: boolean("is_internal_transfer").notNull().default(false),
    /** Příjem podléhá EET? NULL = neposouzeno (starší a importované doklady). */
    subjectToEet: boolean("subject_to_eet"),
    invoiceId: text("invoice_id").references(() => invoices.id, {
      onDelete: "set null",
    }),
    purchaseId: text("purchase_id").references(() => purchases.id, {
      onDelete: "set null",
    }),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("cash_vouchers_company_idx").on(table.companyId),
    uniqueIndex("cash_vouchers_company_number_idx").on(table.companyId, table.number),
  ],
);

export const apiKeys = pgTable(
  "api_keys",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    keyPrefix: text("key_prefix").notNull(),
    keyHash: text("key_hash").notNull(),
    lastUsedAt: text("last_used_at"),
    revokedAt: text("revoked_at"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("api_keys_hash_idx").on(table.keyHash),
    index("api_keys_company_idx").on(table.companyId),
  ],
);

/** Neměnný auditní záznam životního cyklu dokladů (vystavení, odeslání, export, storno, oprava). */
export const documentAuditEvents = pgTable(
  "document_audit_events",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    docKind: text("doc_kind").notNull().default("invoice"), // invoice | purchase | cash_voucher
    documentId: text("document_id").notNull(),
    action: text("action").notNull(), // issued | sent | exported | cancelled | credited | settled | tax_doc_created
    actorUserId: text("actor_user_id"),
    actorLabel: text("actor_label").notNull().default("system"),
    reason: text("reason").notNull().default(""),
    detailJson: text("detail_json").notNull().default("{}"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("doc_audit_company_idx").on(table.companyId),
    index("doc_audit_doc_idx").on(table.companyId, table.documentId),
  ],
);

/**
 * Strukturované odpočty záloh na konečné vyúčtovací faktuře (§ 37a ZDPH).
 * Uchovává vazbu na zálohovou fakturu a/nebo daňový doklad k přijaté platbě po sazbách DPH.
 */
export const invoiceAdvanceDeductions = pgTable(
  "invoice_advance_deductions",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    invoiceId: text("invoice_id")
      .notNull()
      .references(() => invoices.id, { onDelete: "cascade" }),
    sourceProformaId: text("source_proforma_id").references(() => invoices.id, {
      onDelete: "set null",
    }),
    sourceTaxDocumentId: text("source_tax_document_id").references(() => invoices.id, {
      onDelete: "set null",
    }),
    sourceNumber: text("source_number").notNull(),
    taxRate: integer("tax_rate").notNull().default(21),
    targetTaxRate: integer("target_tax_rate"),
    baseMinor: bigint("base_minor", { mode: "number" }).notNull().default(0),
    vatMinor: bigint("vat_minor", { mode: "number" }).notNull().default(0),
    totalMinor: bigint("total_minor", { mode: "number" }).notNull().default(0),
    baseCzkMinor: bigint("base_czk_minor", { mode: "number" }).notNull().default(0),
    vatCzkMinor: bigint("vat_czk_minor", { mode: "number" }).notNull().default(0),
    hasHistoricalCzk: boolean("has_historical_czk").notNull().default(false),
    sourceDate: text("source_date").notNull().default(""),
    wasTaxed: boolean("was_taxed").notNull().default(false),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("inv_adv_ded_company_idx").on(table.companyId),
    index("inv_adv_ded_invoice_idx").on(table.invoiceId),
  ],
);

/** Sdílená DB cache historických kurzovních lístků ČNB (funguje napříč serverless instancemi). */
export const cnbRates = pgTable(
  "cnb_rates",
  {
    id: text("id").primaryKey(),
    /** Požadované datum (ISO YYYY-MM-DD, např. DUZP). */
    requestedDate: text("requested_date").notNull(),
    /** Skutečné datum vyhlášení kurzovního lístku ČNB (ISO YYYY-MM-DD). */
    publishedDate: text("published_date").notNull(),
    listNumber: text("list_number").notNull().default(""),
    currency: text("currency").notNull(),
    amount: integer("amount").notNull().default(1),
    rate: text("rate").notNull(),
    fetchedAt: text("fetched_at").notNull(),
  },
  (table) => [
    uniqueIndex("cnb_rates_date_currency_idx").on(table.requestedDate, table.currency),
  ],
);

/** Účetní uzávěrka období dle DUZP — brání zpětnému vystavování/stornu do uzavřeného období. */
export const closedPeriods = pgTable(
  "closed_periods",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    closedThroughDuzp: text("closed_through_duzp").notNull(),
    closedBy: text("closed_by").notNull().default(""),
    note: text("note").notNull().default(""),
    createdAt: text("created_at").notNull(),
  },
  (table) => [index("closed_periods_company_idx").on(table.companyId)],
);

export type Company = typeof companies.$inferSelect;
export type BankAccount = typeof bankAccounts.$inferSelect;
export type NumberSequence = typeof numberSequences.$inferSelect;
export type Contact = typeof contacts.$inferSelect;
export type Invoice = typeof invoices.$inferSelect;
export type InvoiceItem = typeof invoiceItems.$inferSelect;
export type Payment = typeof payments.$inferSelect;
export type PaymentAllocation = typeof paymentAllocations.$inferSelect;
export type ApiKey = typeof apiKeys.$inferSelect;
export type Purchase = typeof purchases.$inferSelect;
export type CatalogItem = typeof catalogItems.$inferSelect;
export type BankTransaction = typeof bankTransactions.$inferSelect;
export type CashRegister = typeof cashRegisters.$inferSelect;
export type CashVoucher = typeof cashVouchers.$inferSelect;
export type RecurringInvoice = typeof recurringInvoices.$inferSelect;
export type InvoiceTemplate = typeof invoiceTemplates.$inferSelect;
export type EmailLog = typeof emailLogs.$inferSelect;
export type InboxItem = typeof inboxItems.$inferSelect;
export type DocumentAuditEvent = typeof documentAuditEvents.$inferSelect;
export type InvoiceAdvanceDeduction = typeof invoiceAdvanceDeductions.$inferSelect;
export type CnbRateRow = typeof cnbRates.$inferSelect;
export type ClosedPeriod = typeof closedPeriods.$inferSelect;
