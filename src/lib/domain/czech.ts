/**
 * Čistá česká a evropská fakturační pravidla: IČO, DIČ (27 členských států EU),
 * IBAN (ISO 13616), SPAYD QR platba (ČBA 1.0), EPC SEPA QR (EUR), ISO kódy zemí,
 * masky číselných řad a práce s daty v Europe/Prague.
 */

export function normalizeIco(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  if (!digits) return "";
  return digits.length <= 8 ? digits.padStart(8, "0") : digits.slice(0, 8);
}

/**
 * Ověří 8místné české IČO kontrolním součtem modulo 11.
 */
export function validateIco(raw: string): { valid: boolean; normalized: string; error?: string } {
  const digits = raw.replace(/\s+/g, "");
  if (!/^\d{8}$/.test(digits)) {
    return {
      valid: false,
      normalized: digits,
      error: "IČO musí obsahovat přesně 8 číslic.",
    };
  }

  let sum = 0;
  for (let i = 0; i < 7; i++) {
    sum += Number(digits[i]) * (8 - i);
  }
  const mod = sum % 11;
  const expected = mod === 0 ? 1 : mod === 1 ? 0 : 11 - mod;
  const actual = Number(digits[7]);

  if (actual !== expected) {
    return {
      valid: false,
      normalized: digits,
      error: "IČO nemá platný kontrolní součet. Zkontrolujte poslední číslici.",
    };
  }

  return { valid: true, normalized: digits };
}

/** Formáty DIČ / VAT ID pro všech 27 členských států EU + GB a CH. */
const VAT_ID_PATTERNS: Record<string, RegExp> = {
  AT: /^ATU\d{8}$/,
  BE: /^BE[01]\d{9}$/,
  BG: /^BG\d{9,10}$/,
  CY: /^CY\d{8}[A-Z]$/,
  CZ: /^CZ\d{8,10}$/,
  DE: /^DE\d{9}$/,
  DK: /^DK\d{8}$/,
  EE: /^EE\d{9}$/,
  EL: /^EL\d{9}$/,
  GR: /^EL\d{9}$/,
  ES: /^ES[A-Z0-9]\d{7}[A-Z0-9]$/,
  FI: /^FI\d{8}$/,
  FR: /^FR[A-Z0-9]{2}\d{9}$/,
  HR: /^HR\d{11}$/,
  HU: /^HU\d{8}$/,
  IE: /^IE(\d{7}[A-Z]{1,2}|\d[A-Z+*]\d{5}[A-Z])$/,
  IT: /^IT\d{11}$/,
  LT: /^LT(\d{9}|\d{12})$/,
  LU: /^LU\d{8}$/,
  LV: /^LV\d{11}$/,
  MT: /^MT\d{8}$/,
  NL: /^NL\d{9}B\d{2}$/,
  PL: /^PL\d{10}$/,
  PT: /^PT\d{9}$/,
  RO: /^RO\d{2,10}$/,
  SE: /^SE\d{12}$/,
  SI: /^SI\d{8}$/,
  SK: /^SK\d{10}$/,
  GB: /^GB(\d{9}|\d{12}|GD\d{3}|HA\d{3})$/,
  CH: /^CHE\d{9}(MWST|TVA|IVA)?$/,
};

export const EU_COUNTRY_CODES = new Set([
  "AT", "BE", "BG", "CY", "CZ", "DE", "DK", "EE", "EL", "GR", "ES",
  "FI", "FR", "HR", "HU", "IE", "IT", "LT", "LU", "LV", "MT", "NL",
  "PL", "PT", "RO", "SE", "SI", "SK",
]);

export function normalizeDic(raw: string): string {
  return raw.replace(/[\s\-./]+/g, "").toUpperCase();
}

/**
 * Ověří české nebo evropské DIČ (VAT ID) dle formátů všech 27 členských států EU (+ GB, CH).
 * Prázdné DIČ vrací true (volitelné pole; povinnost se kontroluje podle daňového režimu).
 */
export function validateDic(raw: string): boolean {
  const clean = normalizeDic(raw);
  if (!clean) return true;
  if (clean.startsWith("CHE")) return VAT_ID_PATTERNS.CH.test(clean);
  const prefix = clean.slice(0, 2);
  const pattern = VAT_ID_PATTERNS[prefix];
  if (pattern) return pattern.test(clean);
  return /^[A-Z]{2}[A-Z0-9]{6,14}$/.test(clean);
}

export function isCzechDic(raw: string): boolean {
  const clean = normalizeDic(raw);
  return VAT_ID_PATTERNS.CZ.test(clean);
}

export function isNonCzechEuVatId(raw: string): boolean {
  const clean = normalizeDic(raw);
  if (!clean || clean.startsWith("CZ")) return false;
  const prefix = clean.slice(0, 2);
  if (!EU_COUNTRY_CODES.has(prefix)) return false;
  const pattern = VAT_ID_PATTERNS[prefix];
  return pattern ? pattern.test(clean) : false;
}

const COUNTRY_NAME_TO_ISO: Record<string, string> = {
  "ceska republika": "CZ",
  "cesko": "CZ",
  "czech republic": "CZ",
  "czechia": "CZ",
  "cz": "CZ",
  "slovensko": "SK",
  "slovenska republika": "SK",
  "slovakia": "SK",
  "sk": "SK",
  "nemecko": "DE",
  "germany": "DE",
  "deutschland": "DE",
  "de": "DE",
  "rakousko": "AT",
  "austria": "AT",
  "osterreich": "AT",
  "at": "AT",
  "polsko": "PL",
  "poland": "PL",
  "pl": "PL",
  "francie": "FR",
  "france": "FR",
  "fr": "FR",
  "italie": "IT",
  "italy": "IT",
  "it": "IT",
  "spanelsko": "ES",
  "spain": "ES",
  "es": "ES",
  "nizozemsko": "NL",
  "holandsko": "NL",
  "netherlands": "NL",
  "nl": "NL",
  "belgie": "BE",
  "belgium": "BE",
  "be": "BE",
  "irsko": "IE",
  "ireland": "IE",
  "ie": "IE",
  "madarsko": "HU",
  "hungary": "HU",
  "hu": "HU",
  "svedsko": "SE",
  "sweden": "SE",
  "se": "SE",
  "dansko": "DK",
  "denmark": "DK",
  "dk": "DK",
  "finsko": "FI",
  "finland": "FI",
  "fi": "FI",
  "portugalsko": "PT",
  "portugal": "PT",
  "pt": "PT",
  "recko": "GR",
  "greece": "GR",
  "gr": "GR",
  "el": "GR",
  "rumunsko": "RO",
  "romania": "RO",
  "ro": "RO",
  "bulharsko": "BG",
  "bulgaria": "BG",
  "bg": "BG",
  "chorvatsko": "HR",
  "croatia": "HR",
  "hr": "HR",
  "slovinsko": "SI",
  "slovenia": "SI",
  "si": "SI",
  "estonsko": "EE",
  "estonia": "EE",
  "ee": "EE",
  "lotyssko": "LV",
  "latvia": "LV",
  "lv": "LV",
  "litva": "LT",
  "lithuania": "LT",
  "lt": "LT",
  "lucembursko": "LU",
  "luxembourg": "LU",
  "lu": "LU",
  "malta": "MT",
  "mt": "MT",
  "kypr": "CY",
  "cyprus": "CY",
  "cy": "CY",
  "velka britanie": "GB",
  "spojene kralovstvi": "GB",
  "united kingdom": "GB",
  "uk": "GB",
  "gb": "GB",
  "svycarsko": "CH",
  "switzerland": "CH",
  "ch": "CH",
  "usa": "US",
  "spojene staty": "US",
  "spojene staty americke": "US",
  "united states": "US",
  "us": "US",
  "kanada": "CA",
  "canada": "CA",
  "ca": "CA",
  "norsko": "NO",
  "norway": "NO",
  "no": "NO",
  "ukrajina": "UA",
  "ukraine": "UA",
  "ua": "UA",
};

/** Kód země podle názvu, ISO kódu nebo předpony DIČ; null = z údajů ji určit nelze. */
export function findCountryCode(country?: string | null, fallbackDic?: string | null): string | null {
  if (country && country.trim()) {
    const clean = country.trim();
    if (/^[A-Z]{2}$/.test(clean)) return clean === "EL" ? "GR" : clean;
    const norm = clean
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .trim();
    if (COUNTRY_NAME_TO_ISO[norm]) return COUNTRY_NAME_TO_ISO[norm];
  }
  if (fallbackDic) {
    const dic = normalizeDic(fallbackDic);
    const prefix = dic.slice(0, 2);
    if (/^[A-Z]{2}$/.test(prefix)) return prefix === "EL" ? "GR" : prefix;
  }
  return null;
}

/** Převede název země nebo ISO kód na 2písmenný ISO 3166-1 alpha-2 kód (výchozí CZ). */
export function resolveCountryCode(country?: string | null, fallbackDic?: string | null): string {
  return findCountryCode(country, fallbackDic) ?? "CZ";
}

/** Číselník aktivních kódů bank a spořitelních družstev dle ČNB. */
export const CZECH_BANK_CODES = new Set<string>([
  "0100", // Komerční banka
  "0300", // ČSOB
  "0600", // MONETA Money Bank
  "0710", // ČNB
  "0800", // Česká spořitelna
  "2010", // Fio banka
  "2020", // MUFG Bank
  "2060", // Citfin
  "2070", // TRINITY BANK
  "2100", // Hypoteční banka
  "2200", // Peněžní dům
  "2220", // Artesa
  "2250", // Banka CREDITAS
  "2260", // NEY spořitelní družstvo
  "2275", // Podnikatelská družstevní záložna
  "2600", // Citibank
  "2700", // UniCredit Bank
  "3030", // Air Bank
  "3050", // BNP Paribas Personal Finance
  "3060", // PKO BP
  "3500", // ING Bank
  "4000", // Max banka / Expobank
  "4300", // Národní rozvojová banka
  "5500", // Raiffeisenbank
  "5800", // J&T BANKA
  "6000", // PPF banka
  "6100", // Equa / Raiffeisen
  "6200", // COMMERZBANK
  "6210", // mBank
  "6300", // BNP Paribas
  "6363", // Partners Banka
  "6600", // PKO BP / ČNB 256
  "6700", // Všeobecná úverová banka
  "6800", // Sberbank CZ
  "7101", // ČNB 256
  "7910", // Deutsche Bank
  "7950", // Raiffeisen stavební spořitelna
  "7960", // ČSOB Stavební spořitelna
  "7970", // MONETA Stavební Spořitelna
  "7990", // Modrá pyramida
  "8030", // Volksbank Raiffeisenbank Nordoberpfalz
  "8040", // Oberbank
  "8060", // Stavební spořitelna České spořitelny
  "8090", // Česká exportní banka
  "8150", // HSBC
  "8190", // Sparkasse Oberlausitz-Niederschlesien
  "8198", // FAS Finance
  "8199", // MoneyPolo
  "8200", // PRIVAT BANK
  "8220", // Payment Execution
  "8230", // ABAPAY
  "8240", // Družstevní záložna Kredit
  "8250", // Bank of China
  "8255", // Bank of Communications
  "8265", // ICBC
  "8270", // Fairplay Pay
  "8280", // B-Efekt
  "8293", // Mercurius pro
  "8299", // BESTPAY
  "8500", // Ferratum Bank
  "8610", // ČNB 256
  "8620", // Comgate (ČNB 256)
  "8660", // ČNB 256
]);

const MOD11_PREFIX_WEIGHTS = [10, 5, 8, 4, 2, 1] as const;
const MOD11_NUMBER_WEIGHTS = [6, 3, 7, 9, 10, 5, 8, 4, 2, 1] as const;

function checkCzechMod11(digits: string, weights: readonly number[]): boolean {
  const padded = digits.padStart(weights.length, "0");
  let sum = 0;
  for (let i = 0; i < weights.length; i++) {
    sum += Number(padded[i]) * weights[i];
  }
  return sum % 11 === 0;
}

/**
 * Validuje české číslo účtu (`[předčíslí-]číslo/kód`) dle vyhlášky ČNB č. 169/2011 Sb.
 * (syntaktický formát, min. 2 nenulové číslice v základu, vážený kontrolní součet mod-11, platný kód banky).
 */
export function validateCzechBankAccount(
  raw: string,
  bankCodeOverride?: string,
):
  | { ok: true; prefix: string; number: string; bankCode: string; normalized: string; iban: string }
  | { ok: false; error: string } {
  const trimmed = raw.trim().replace(/\s+/g, "");
  if (!trimmed) {
    return { ok: false, error: "Zadejte číslo bankovního účtu." };
  }
  const match = /^(?:(\d{1,6})-)?(\d{1,10})(?:\/(\d{4}))?$/.exec(trimmed);
  if (!match) {
    return {
      ok: false,
      error: "Neplatný formát českého účtu — použijte tvar [předčíslí-]číslo/kód banky (např. 19-2000145399/0800).",
    };
  }
  const prefix = match[1] ?? "";
  const number = match[2] ?? "";
  const bankCode = (bankCodeOverride?.trim() || match[3] || "").replace(/\D/g, "");
  if (!/^\d{4}$/.test(bankCode)) {
    return { ok: false, error: "Chybí 4místný kód banky za lomítkem (např. /2010)." };
  }
  if (!CZECH_BANK_CODES.has(bankCode)) {
    return { ok: false, error: `Neznámý kód české banky „${bankCode}“ (není v číselníku ČNB).` };
  }
  const nonZeroBaseDigits = number.replace(/0/g, "").length;
  if (nonZeroBaseDigits < 2) {
    return { ok: false, error: "Základní část čísla účtu musí obsahovat alespoň 2 nenulové číslice." };
  }
  if (prefix && !checkCzechMod11(prefix, MOD11_PREFIX_WEIGHTS)) {
    return { ok: false, error: "Předčíslí bankovního účtu neprošlo kontrolou modulo 11 (pravděpodobný překlep)." };
  }
  if (!checkCzechMod11(number, MOD11_NUMBER_WEIGHTS)) {
    return { ok: false, error: "Číslo bankovního účtu neprošlo kontrolou modulo 11 (pravděpodobný překlep)." };
  }

  const bban = bankCode.padStart(4, "0") + prefix.padStart(6, "0") + number.padStart(10, "0");
  const numeric = `${bban}123500`;
  let remainder = 0;
  for (const ch of numeric) {
    remainder = (remainder * 10 + Number(ch)) % 97;
  }
  const checkDigits = String(98 - remainder).padStart(2, "0");
  const iban = `CZ${checkDigits}${bban}`;
  const normalized = `${prefix ? `${prefix}-` : ""}${number}/${bankCode}`;
  return { ok: true, prefix, number, bankCode, normalized, iban };
}

/**
 * Validuje bankovní účet a/nebo IBAN při ukládání nastavení firmy či bankovního účtu.
 * Pro tuzemské české účty vynucuje ČNB mod-11 + kód banky; pro zahraniční IBAN (EUR apod.) ISO 13616 mod-97.
 */
export function validateBankAccountInput(input: {
  accountNumber?: string;
  iban?: string;
  currency?: string;
}):
  | { ok: true; accountNumber: string; bankCode: string; iban: string }
  | { ok: false; error: string } {
  const rawAcc = (input.accountNumber ?? "").trim();
  const rawIban = (input.iban ?? "").replace(/\s+/g, "").toUpperCase();
  const currency = (input.currency ?? "CZK").trim().toUpperCase();

  // Pokud uživatel zadal IBAN přímo do pole číslo účtu (např. EUR zahraniční účet)
  const effectiveIban =
    rawIban || (/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(rawAcc.replace(/\s+/g, "").toUpperCase())
      ? rawAcc.replace(/\s+/g, "").toUpperCase()
      : "");

  if (effectiveIban) {
    if (!validateIban(effectiveIban)) {
      return { ok: false, error: `Neplatný IBAN „${effectiveIban}“ (neprošel kontrolou modulo 97).` };
    }
    if (effectiveIban.startsWith("CZ")) {
      const bankCode = effectiveIban.slice(4, 8);
      const prefix = effectiveIban.slice(8, 14).replace(/^0+/, "");
      const number = effectiveIban.slice(14, 24).replace(/^0+/, "");
      const domestic = validateCzechBankAccount(`${prefix ? `${prefix}-` : ""}${number}/${bankCode}`);
      if (!domestic.ok) return domestic;
      // Pokud je vyplněno i české accountNumber, musí projít validací a odpovídat IBANu.
      // Starší / z iDokladu importované doklady mívají accountNumber bez "/kód banky"
      // a kód banky nesou v CZ IBANu — bez lomítka doplníme kód banky z ověřeného IBANu
      // a ověříme shodu IBANů (při explicitním "/kód" jej nikdy nepřepisujeme).
      if (rawAcc && rawAcc.replace(/\s+/g, "").toUpperCase() !== effectiveIban) {
        const accCheck = validateCzechBankAccount(
          rawAcc,
          rawAcc.includes("/") ? undefined : bankCode,
        );
        if (!accCheck.ok) return accCheck;
        if (accCheck.iban !== effectiveIban) {
          return { ok: false, error: "Zadaný IBAN neodpovídá zadanému číslu českého účtu." };
        }
        return { ok: true, accountNumber: accCheck.normalized, bankCode: accCheck.bankCode, iban: effectiveIban };
      }
      return { ok: true, accountNumber: domestic.normalized, bankCode: domestic.bankCode, iban: effectiveIban };
    }
    // Zahraniční (ne-CZ) IBAN: nesmí být kombinován s jiným (např. českým) číslem účtu,
    // aby ruční platba a QR kód nikdy nemířily na dva různé bankovní účty!
    const compactRawAcc = rawAcc.replace(/\s+/g, "").toUpperCase();
    if (compactRawAcc && compactRawAcc !== effectiveIban) {
      return {
        ok: false,
        error:
          "Nelze kombinovat české nebo odlišné číslo účtu se zahraničním IBANem — pro zahraniční účet zadejte pouze IBAN.",
      };
    }
    return {
      ok: true,
      accountNumber: effectiveIban,
      bankCode: "",
      iban: effectiveIban,
    };
  }

  if (rawAcc) {
    const domestic = validateCzechBankAccount(rawAcc);
    if (!domestic.ok) return domestic;
    return {
      ok: true,
      accountNumber: domestic.normalized,
      bankCode: domestic.bankCode,
      iban: domestic.iban,
    };
  }

  return {
    ok: false,
    error: currency === "CZK"
      ? "Zadejte platné české číslo účtu (např. 19-2000145399/0800) nebo IBAN."
      : "Zadejte platný IBAN (nebo české číslo účtu).",
  };
}

/** Ověří IBAN dle ISO 13616 (kontrolní součet modulo 97). */
export function validateIban(raw: string): boolean {
  const compact = raw.replace(/\s+/g, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(compact)) return false;
  if (compact.startsWith("CZ") && !/^CZ\d{22}$/.test(compact)) return false;
  const rearranged = compact.slice(4) + compact.slice(0, 4);
  const numeric = rearranged.replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let remainder = 0;
  for (const ch of numeric) {
    remainder = (remainder * 10 + Number(ch)) % 97;
  }
  return remainder === 1;
}

/**
 * Převede české číslo účtu (`[předčíslí-]číslo/kód`) na 24znakový IBAN dle ISO 13616.
 * Ve výchozím přísném režimu (`strict = true`) odmítá neplatné účty (špatný formát,
 * selhání mod-11, neexistující kód banky), aby se nikdy nevygeneroval zdánlivě platný IBAN / QR kód.
 * Režim `strict = false` je určen pouze pro normalizaci protiúčtů z příchozích bankovních výpisů.
 */
export function czechAccountToIban(
  accountNumber: string,
  bankCodeOverride?: string,
  options?: { strict?: boolean },
): string {
  const strict = options?.strict ?? true;
  if (strict) {
    const checked = validateCzechBankAccount(accountNumber, bankCodeOverride);
    return checked.ok ? checked.iban : "";
  }
  const trimmed = accountNumber.trim().replace(/\s+/g, "");
  if (!trimmed) return "";
  const match = /^(?:(\d{1,6})-)?(\d{1,10})(?:\/(\d{4}))?$/.exec(trimmed);
  if (!match) return "";
  const prefix = match[1] ?? "";
  const number = match[2] ?? "";
  const bankCode = (bankCodeOverride?.trim() || match[3] || "").replace(/\D/g, "");
  if (!/^\d{4}$/.test(bankCode) || !number) return "";
  const bban = bankCode.padStart(4, "0") + prefix.padStart(6, "0") + number.padStart(10, "0");
  const numeric = `${bban}123500`;
  let remainder = 0;
  for (const ch of numeric) {
    remainder = (remainder * 10 + Number(ch)) % 97;
  }
  const checkDigits = String(98 - remainder).padStart(2, "0");
  return `CZ${checkDigits}${bban}`;
}

/** Extrahuje 4místný český kód banky z čísla účtu nebo CZ IBANu. */
export function extractCzechBankCode(accountNumber?: string, iban?: string): string {
  if (accountNumber && accountNumber.includes("/")) {
    const code = accountNumber.split("/")[1]?.replace(/\D/g, "") ?? "";
    if (/^\d{4}$/.test(code)) return code;
  }
  const compactIban = (iban ?? "").replace(/\s+/g, "").toUpperCase();
  if (/^CZ\d{22}$/.test(compactIban)) {
    return compactIban.slice(4, 8);
  }
  return "";
}

export function formatIban(iban: string): string {
  const clean = iban.replace(/\s+/g, "").toUpperCase();
  return clean.replace(/(.{4})(?=.)/g, "$1 ");
}

export function stripDiacriticsAscii(input: string): string {
  return input
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Za-z0-9 .,\-/]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export interface SpaydInput {
  iban: string;
  bic?: string;
  amountMinor: number;
  currency?: string;
  dueDate?: string; // YYYY-MM-DD
  variableSymbol?: string;
  constantSymbol?: string;
  specificSymbol?: string;
  message?: string;
}

/**
 * Sestaví platební řetězec SPAYD 1.0 dle specifikace ČBA pro QR Platbu.
 * Ověřuje platnost IBAN (mod 97), ISO 4217 měnu, kladnou částku a reálné datum splatnosti.
 */
export function buildSpayd(input: SpaydInput): string {
  const iban = input.iban.replace(/\s+/g, "").toUpperCase();
  if (!iban || !validateIban(iban) || !Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) {
    return "";
  }
  // SPAYD 1.0 AM má strop 999999999.99 (max 10 znaků vč. tečky)
  if (input.amountMinor > 99_999_999_999) return "";

  const currency = (input.currency ?? "CZK").trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) return "";

  const bic = (input.bic ?? "").replace(/\s+/g, "").toUpperCase();
  const acc = !iban.startsWith("CZ") && /^[A-Z0-9]{8,11}$/.test(bic) ? `${iban}+${bic}` : iban;

  const amount = (input.amountMinor / 100).toFixed(2);
  const parts: string[] = [
    "SPD*1.0",
    `ACC:${acc}`,
    `AM:${amount}`,
    `CC:${currency}`,
  ];

  if (input.dueDate && isRealIsoDate(input.dueDate)) {
    parts.push(`DT:${input.dueDate.replace(/-/g, "")}`);
  }

  const vs = (input.variableSymbol ?? "").replace(/\D/g, "").slice(0, 10);
  if (vs) parts.push(`X-VS:${vs}`);

  const ks = (input.constantSymbol ?? "").replace(/\D/g, "").slice(0, 4);
  if (ks) parts.push(`X-KS:${ks}`);

  const ss = (input.specificSymbol ?? "").replace(/\D/g, "").slice(0, 10);
  if (ss) parts.push(`X-SS:${ss}`);

  if (input.message) {
    // SPAYD 1.0: znak '*' je oddělovač polí a nesmí se objevit v hodnotě MSG.
    const cleanMsg = stripDiacriticsAscii(input.message)
      .replace(/\*/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .toUpperCase()
      .slice(0, 60);
    if (cleanMsg) parts.push(`MSG:${cleanMsg}`);
  }

  return parts.join("*");
}

export interface EpcSepaQrInput {
  iban: string;
  bic?: string;
  beneficiaryName: string;
  amountMinor: number;
  currency?: string;
  remittanceText?: string;
}

/**
 * Sestaví evropský SEPA QR kód dle standardu EPC069-12 v002 (pro EUR platby).
 */
export function buildEpcSepaQr(input: EpcSepaQrInput): string {
  const currency = (input.currency ?? "EUR").trim().toUpperCase();
  if (currency !== "EUR") return "";
  const iban = input.iban.replace(/\s+/g, "").toUpperCase();
  if (!iban || !validateIban(iban)) return "";
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0 || input.amountMinor > 99_999_999_999) {
    return "";
  }
  const bic = (input.bic ?? "").replace(/\s+/g, "").toUpperCase();
  const name = stripDiacriticsAscii(input.beneficiaryName).slice(0, 70);
  if (!name) return "";
  const amount = `EUR${(input.amountMinor / 100).toFixed(2)}`;
  const remittance = stripDiacriticsAscii(input.remittanceText ?? "").slice(0, 140);

  return [
    "BCD",
    "002",
    "1",
    "SCT",
    /^[A-Z0-9]{8,11}$/.test(bic) ? bic : "",
    name,
    iban,
    amount,
    "",
    "",
    remittance,
  ].join("\n");
}

/** Skladba čísla dokladu za prefixem: rok (čtyř-/dvoumístný/žádný) a pořadí (n). */
export const NUMBER_PATTERNS = ["yyyy-n", "yy-n", "n-yyyy", "n-yy", "n"] as const;
export type NumberPattern = (typeof NUMBER_PATTERNS)[number];
export const DEFAULT_NUMBER_PATTERN: NumberPattern = "yyyy-n";

export function formatInvoiceNumber(
  prefix: string,
  year: number,
  sequenceNumber: number,
  padding = 4,
  separator = "-",
  pattern: string = DEFAULT_NUMBER_PATTERN,
): string {
  const counter = String(sequenceNumber).padStart(padding, "0");
  const fullYear = String(year);
  const shortYear = fullYear.slice(-2);
  switch (pattern) {
    case "yy-n":
      return `${prefix}${shortYear}${separator}${counter}`;
    case "n-yyyy":
      return `${prefix}${counter}${separator}${fullYear}`;
    case "n-yy":
      return `${prefix}${counter}${separator}${shortYear}`;
    case "n":
      return `${prefix}${counter}`;
    default:
      return `${prefix}${fullYear}${separator}${counter}`;
  }
}

const DOC_TYPE_VS_PREFIX: Partial<Record<string, string>> = {
  proforma: "9",
  credit_note: "8",
  debit_note: "7",
  sales_receipt: "6",
  tax_document: "5",
  quote: "4",
};

/**
 * Extrahuje max. 10místný číselný variabilní symbol.
 * Při explicitně zadaném `docType` (vydávané doklady v Manymi) přidá pro ne-faktury
 * rozlišovací předponu (9/8/7/6/5/4), aby `2026-0001` a `Z-2026-0001` nikdy nekolidovaly
 * na stejném VS při bankovním párování. Bez `docType` (např. čísla přijatých faktur od dodavatelů
 * nebo importy) zachovává čisté číslice bez hádání typu z prefixu.
 */
export function extractVariableSymbol(invoiceNumber: string, docType?: string): string {
  const digits = invoiceNumber.replace(/\D/g, "");
  if (!digits) return "";
  const typePrefix = docType ? DOC_TYPE_VS_PREFIX[docType] : undefined;
  if (typePrefix) {
    // Pokud by prefix + digits mělo > 10 znaků, zachováme prefix + posledních 9 číslic
    const body = digits.length > 9 ? digits.slice(-9) : digits;
    return `${typePrefix}${body}`;
  }
  return digits.slice(0, 10);
}

/**
 * Je uložený variabilní symbol automatický? Prázdný, nebo odvozený z čísla téhož dokladu. Výslovně
 * zadaný VS (`explicitVariableSymbol`) automatický není, ani když se s číslicemi čísla náhodou
 * shoduje (`KONCEPT-43C6AAF0` a VS 4360). Jiný VS někdo zadal a změna čísla ho nesmí přepsat.
 */
export function isAutomaticVariableSymbol(
  variableSymbol: string,
  number: string,
  docType?: string,
  explicitVariableSymbol?: string | null,
): boolean {
  const vs = variableSymbol.trim();
  if (!vs) return true;
  if (explicitVariableSymbol === vs) return false;
  return vs === extractVariableSymbol(number, docType) || vs === extractVariableSymbol(number);
}

const PRAGUE_DATE = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Prague",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** YYYY-MM-DD, které je skutečným kalendářním datem (odmítá např. 2026-02-30). */
export function isRealIsoDate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/** Dnešní datum v českém kalendáři (Europe/Prague), nezávisle na časové zóně serveru. */
export function todayIso(now = new Date()): string {
  return PRAGUE_DATE.format(now);
}

export function addDaysIso(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const date = new Date(Date.UTC(y, (m ?? 1) - 1, d ?? 1));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function daysBetweenIso(fromIso: string, toIso: string): number {
  const [fy, fm, fd] = fromIso.split("-").map(Number);
  const [ty, tm, td] = toIso.split("-").map(Number);
  const a = Date.UTC(fy, (fm ?? 1) - 1, fd ?? 1);
  const b = Date.UTC(ty, (tm ?? 1) - 1, td ?? 1);
  return Math.round((b - a) / 86_400_000);
}

/**
 * Odstraní z popisu položky zálohové faktury úvodní formulaci typu „Záloha na …“ / „Záloha za …“,
 * aby položka na konečné vyúčtovací faktuře popisovala dodané plnění (záloha se odečítá níže).
 */
export function stripDepositPrefixFromItemDescription(description: string): string {
  const trimmed = description.trim();
  if (!trimmed) return "";
  const stripped = trimmed
    .replace(/^(?:záloha|zaloha)\s+(?:na|za|k)\s+/i, "")
    .replace(/^(?:záloha|zaloha)\s*[-–—:]\s*/i, "")
    .trim();
  if (!stripped) return trimmed;
  return stripped.charAt(0).toUpperCase() + stripped.slice(1);
}

const SIMPLE_EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]{2,}$/;

/**
 * Rozparsuje seznam e-mailových příjemců oddělených středníkem (případně čárkou/novým řádkem),
 * deduplikuje bez ohledu na velikost písmen a ověří každou adresu.
 */
export function parseEmailRecipients(
  raw: string,
  maxRecipients = 10,
): { ok: true; recipients: string[] } | { ok: false; error: string } {
  const parts = raw
    .split(/[;,\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (parts.length === 0) {
    return { ok: false, error: "Zadejte alespoň jednu e-mailovou adresu příjemce." };
  }

  const seen = new Set<string>();
  const recipients: string[] = [];
  for (const addr of parts) {
    if (!SIMPLE_EMAIL_RE.test(addr)) {
      return { ok: false, error: `Neplatná e-mailová adresa: „${addr}“.` };
    }
    const key = addr.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      recipients.push(addr);
    }
  }

  if (recipients.length > maxRecipients) {
    return {
      ok: false,
      error: `Lze zadat nejvýše ${maxRecipients} příjemců najednou.`,
    };
  }

  return { ok: true, recipients };
}
