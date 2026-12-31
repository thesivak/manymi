import { czechAccountToIban } from "./czech";

export { normalizeCurrencyCode } from "./currencies";

/**
 * Výběr bankovního účtu firmy pro doklad. Čisté funkce bez DB, sdílí je editor dokladu (klient),
 * webové API i MCP, aby pravidlo bylo všude stejné:
 *
 *   výslovný účet na dokladu > výchozí účet odběratele
 *   > účet firmy v měně dokladu (i CZK) > výchozí účet firmy.
 *
 * Účet odběratele platí vždy, i když je v jiné měně než doklad (volající na to upozorní přes
 * `bankCurrencyMismatch`). Bez výslovné měny se měna dokladu odvodí z odběratele, i jen z měny
 * jeho účtu (`resolveDocumentCurrency`), takže se obě hodnoty běžně shodují.
 *
 * Původ volby (`BankAccountSelection`) se ukládá na doklad (`invoices.bank_account_source`):
 * výslovně zvolený účet (`explicit`) zůstává i po změně měny, automatický se přepočítá.
 */
export type BankAccountSelection = "explicit" | "contact" | "currency" | "default" | "none";

/** Uložitelný původ účtu na dokladu. */
export const BANK_ACCOUNT_SOURCES = ["explicit", "contact", "currency", "default"] as const;
export type StoredBankAccountSource = (typeof BANK_ACCOUNT_SOURCES)[number];

export function isStoredBankAccountSource(v: unknown): v is StoredBankAccountSource {
  return typeof v === "string" && (BANK_ACCOUNT_SOURCES as readonly string[]).includes(v);
}

export interface BankAccountLike {
  id: string;
  label: string;
  accountNumber: string;
  bankCode?: string | null;
  iban: string;
  swift: string;
  currency?: string | null;
  isDefault: boolean;
  createdAt?: string;
}

function compact(v: string): string {
  return v.replace(/\s+/g, "").toUpperCase();
}

export function accountCurrency(acc: Pick<BankAccountLike, "currency">): string {
  return (acc.currency || "CZK").trim().toUpperCase() || "CZK";
}

/** Výchozí účet první, pak nejstarší (pořadí jako v Nastavení). */
export function sortBankAccounts<T extends BankAccountLike>(rows: T[]): T[] {
  return [...rows].sort((a, b) => {
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    const ac = a.createdAt ?? "";
    const bc = b.createdAt ?? "";
    if (ac !== bc) return ac < bc ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/** Číslo účtu s kódem banky tak, jak ho doména ukládá na doklad (`123/0800`). */
export function formattedAccountNumber(acc: Pick<BankAccountLike, "accountNumber" | "bankCode">): string {
  const no = (acc.accountNumber ?? "").trim();
  const code = (acc.bankCode ?? "").replace(/\D/g, "");
  if (no && !no.includes("/") && !/^[A-Z]{2}\d{2}/i.test(compact(no)) && /^\d{4}$/.test(code)) {
    return `${no}/${code}`;
  }
  return no;
}

export function accountIban(acc: Pick<BankAccountLike, "accountNumber" | "bankCode" | "iban">): string {
  return compact(acc.iban || czechAccountToIban(formattedAccountNumber(acc), acc.bankCode ?? undefined) || "");
}

/** České číslo účtu bez úvodních nul: `000123-0000456/0800` = `123-456/0800`. */
function czechAccountKey(raw: string): { prefix: string; number: string; code: string } | null {
  const m = /^(?:(\d{1,6})-)?(\d{1,10})(?:\/(\d{4}))?$/.exec(compact(raw));
  if (!m) return null;
  const strip = (s: string | undefined) => (s ?? "").replace(/^0+/, "");
  return { prefix: strip(m[1]), number: strip(m[2]), code: m[3] ?? "" };
}

/**
 * Najde účet firmy podle id, IBAN nebo čísla účtu. Číslo bez kódu banky (`2217426263`) stačí,
 * pokud je jednoznačné. Cizí nebo neexistující účet je chyba (bez prozrazení cizích dat).
 */
export function matchBankAccountRef<T extends BankAccountLike>(accounts: T[], rawRef: string): T {
  const ref = rawRef.trim();
  if (!ref) throw new Error("Bankovní účet nesmí být prázdný.");

  const byId = accounts.find((a) => a.id === ref);
  if (byId) return byId;

  const refCompact = compact(ref);
  let matches: T[] = [];
  if (/^[A-Z]{2}\d{2}[A-Z0-9]+$/.test(refCompact)) {
    matches = accounts.filter((a) => accountIban(a) === refCompact || compact(a.accountNumber) === refCompact);
  } else {
    const key = czechAccountKey(ref);
    if (key) {
      matches = accounts.filter((a) => {
        const accKey = czechAccountKey(formattedAccountNumber(a));
        if (!accKey) return false;
        return accKey.prefix === key.prefix && accKey.number === key.number && (!key.code || accKey.code === key.code);
      });
    }
  }

  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new Error(
      `Bankovní účet „${ref}“ není jednoznačný (${matches.map((m) => formattedAccountNumber(m)).join(", ")}). Zadejte id účtu nebo číslo včetně kódu banky.`,
    );
  }
  throw new Error(
    `Bankovní účet „${ref}“ firma nemá. Zadejte id, číslo účtu nebo IBAN některého z účtů firmy (zjistíte je nástrojem list_bank_accounts).`,
  );
}

/**
 * Účet pro doklad bez výslovného výběru (viz pořadí v záhlaví souboru). Je-li výchozí účet firmy
 * v měně dokladu, vyhrává; jinak účet v měně dokladu (i pro CZK, když je výchozí účet eurový):
 * výchozí > ve stejné bance jako výchozí účet firmy > nejstarší. Bez účtu v měně dokladu výchozí účet.
 */
export function chooseDocumentBankAccount<T extends BankAccountLike>(
  accounts: T[],
  params: { currency: string; contactDefaultBankAccountId?: string | null },
): { account: T | null; selection: BankAccountSelection } {
  const sorted = sortBankAccounts(accounts);
  const cur = params.currency.trim().toUpperCase() || "CZK";

  if (params.contactDefaultBankAccountId) {
    const contactAcc = sorted.find((a) => a.id === params.contactDefaultBankAccountId);
    if (contactAcc) return { account: contactAcc, selection: "contact" };
  }

  const fallback = sorted[0] ?? null;
  if (fallback && accountCurrency(fallback) === cur) return { account: fallback, selection: "default" };
  const inCurrency = sorted.filter((a) => accountCurrency(a) === cur);
  if (inCurrency.length > 0) {
    const bankOf = (a: T) => (a.bankCode || "").trim() || compact(a.swift);
    const defaultBank = fallback ? bankOf(fallback) : "";
    const sameBank = defaultBank ? inCurrency.find((a) => bankOf(a) === defaultBank) : undefined;
    const chosen = inCurrency.find((a) => a.isDefault) ?? sameBank ?? inCurrency[0]!;
    return { account: chosen, selection: "currency" };
  }
  return { account: fallback, selection: fallback ? "default" : "none" };
}

/** Měna výchozího účtu odběratele (pro odvození měny dokladu), null = účet nemá nebo už neexistuje. */
export function contactAccountCurrency(
  accounts: Array<Pick<BankAccountLike, "id" | "currency">>,
  contactDefaultBankAccountId: string | null | undefined,
): string | null {
  const acc = contactDefaultBankAccountId ? accounts.find((a) => a.id === contactDefaultBankAccountId) : undefined;
  return acc ? accountCurrency(acc) : null;
}

/** Upozornění, že automaticky vybraný účet není v měně dokladu (stejné v UI i MCP), jinak null. */
export function bankCurrencyMismatch(
  account: Pick<BankAccountLike, "accountNumber" | "bankCode" | "currency">,
  selection: BankAccountSelection,
  documentCurrency: string,
): string | null {
  const cur = documentCurrency.trim().toUpperCase();
  const accCur = accountCurrency(account);
  if (accCur === cur) return null;
  const why =
    selection === "contact"
      ? "je to výchozí účet odběratele, který má přednost před účtem v měně dokladu"
      : selection === "explicit"
        ? "byl zvolen výslovně"
        : `firma účet v měně ${cur} nemá`;
  return `Účet ${formattedAccountNumber(account)} je v měně ${accCur}, doklad v ${cur} (${why}).`;
}

/** Otisk účtu ze snapshotu dokladu (IBAN, jinak číslo účtu); prázdný = doklad účet nemá. */
export function bankSnapshotRef(snapshot: { accountNumber?: string | null; iban?: string | null }): string {
  const accountNumber = snapshot.accountNumber ?? "";
  return accountIban({ accountNumber, iban: snapshot.iban ?? "" }) || compact(accountNumber);
}

/**
 * Uložený původ účtu, kterému lze věřit. `bank_account_source_ref` je otisk účtu, ke kterému se
 * původ zapsal: když se od snapshotu liší, účet mezitím změnila verze aplikace, která původ
 * neukládá (souběh při nasazení), tedy ho někdo vybral ručně. Bez otisku automatickému původu
 * nevěříme (null = posoudí se podle pravidla v `effectiveBankAccountSource`).
 */
export function trustedBankAccountSource(doc: {
  bankAccountSource: string | null;
  bankAccountSourceRef: string | null;
  bankSnapshotJson: string;
}): StoredBankAccountSource | null {
  if (!isStoredBankAccountSource(doc.bankAccountSource)) return null;
  if (doc.bankAccountSource === "explicit") return "explicit";
  if (doc.bankAccountSourceRef === null) return null;
  const current = bankSnapshotRef(JSON.parse(doc.bankSnapshotJson || "{}"));
  return doc.bankAccountSourceRef === current ? doc.bankAccountSource : "explicit";
}

/**
 * Původ účtu uloženého na dokladu. Doklady s prázdným `bank_account_source` (vzniklé před jeho
 * zavedením) bereme jako automatické, jen pokud uložený účet je přesně ten, který by pravidlo
 * vybralo; jinak jako výslovně zvolený (nezměníme ho potichu).
 */
export function effectiveBankAccountSource<T extends BankAccountLike>(
  accounts: T[],
  params: {
    stored: string | null | undefined;
    currentAccountId: string | null | undefined;
    currency: string;
    contactDefaultBankAccountId?: string | null;
  },
): StoredBankAccountSource {
  if (isStoredBankAccountSource(params.stored)) return params.stored;
  if (!params.currentAccountId) return "explicit";
  const auto = chooseDocumentBankAccount(accounts, {
    currency: params.currency,
    contactDefaultBankAccountId: params.contactDefaultBankAccountId,
  });
  if (auto.account?.id === params.currentAccountId && auto.selection !== "none") {
    return auto.selection as StoredBankAccountSource;
  }
  return "explicit";
}

/**
 * Účet firmy, který odpovídá snapshotu účtu uloženému na dokladu. Má-li snapshot IBAN, rozhoduje
 * jen přesná shoda IBAN: stejné číslo účtu v jiné bance je jiný účet, doklad si pak ponechá svůj
 * snapshot. Podle čísla účtu se hledá jen bez IBAN a jen při jednoznačné shodě.
 */
export function findAccountForSnapshot<T extends BankAccountLike>(
  accounts: T[],
  snapshot: { accountNumber?: string | null; iban?: string | null },
): T | null {
  const number = compact(snapshot.accountNumber ?? "");
  const iban = compact(snapshot.iban ?? "") || (/^[A-Z]{2}\d{2}/.test(number) ? number : "");
  if (iban) return accounts.find((a) => accountIban(a) === iban || compact(a.accountNumber) === iban) ?? null;

  const key = czechAccountKey(number);
  const matches = accounts.filter((a) => {
    const accNumber = compact(formattedAccountNumber(a));
    const accKey = czechAccountKey(accNumber);
    if (!key || !accKey) return Boolean(number) && accNumber === number;
    return accKey.prefix === key.prefix && accKey.number === key.number && (!key.code || accKey.code === key.code);
  });
  return matches.length === 1 ? matches[0]! : null;
}
