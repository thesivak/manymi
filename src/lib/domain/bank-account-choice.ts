import { czechAccountToIban } from "./czech";

/**
 * Výběr bankovního účtu firmy pro doklad. Čisté funkce bez DB, sdílí je editor dokladu (klient),
 * webové API i MCP, aby pravidlo bylo všude stejné:
 *
 *   výslovný účet na dokladu > výchozí účet odběratele (je-li v měně dokladu)
 *   > účet firmy v měně dokladu (jen cizí měna) > výchozí účet firmy.
 */
export type BankAccountSelection = "explicit" | "contact" | "currency" | "default" | "none";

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
 * Účet pro doklad bez výslovného výběru (viz pořadí v záhlaví souboru). U cizí měny a více účtů
 * v ní má přednost výchozí účet, pak účet ve stejné bance jako výchozí účet firmy, pak nejstarší.
 */
export function chooseDocumentBankAccount<T extends BankAccountLike>(
  accounts: T[],
  params: { currency: string; contactDefaultBankAccountId?: string | null },
): { account: T | null; selection: BankAccountSelection } {
  const sorted = sortBankAccounts(accounts);
  const cur = params.currency.trim().toUpperCase() || "CZK";

  if (params.contactDefaultBankAccountId) {
    const contactAcc = sorted.find((a) => a.id === params.contactDefaultBankAccountId);
    if (contactAcc && accountCurrency(contactAcc) === cur) return { account: contactAcc, selection: "contact" };
  }

  const fallback = sorted[0] ?? null;
  if (cur !== "CZK") {
    const inCurrency = sorted.filter((a) => accountCurrency(a) === cur);
    if (inCurrency.length > 0) {
      const bankOf = (a: T) => (a.bankCode || "").trim() || compact(a.swift);
      const defaultBank = fallback ? bankOf(fallback) : "";
      const sameBank = defaultBank ? inCurrency.find((a) => bankOf(a) === defaultBank) : undefined;
      const chosen = inCurrency.find((a) => a.isDefault) ?? sameBank ?? inCurrency[0]!;
      return { account: chosen, selection: "currency" };
    }
  }
  return { account: fallback, selection: fallback ? "default" : "none" };
}

/** Kód měny ISO 4217 (3 písmena), velkými písmeny; jinak null. */
export function normalizeCurrencyCode(raw: string): string | null {
  const cur = raw.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(cur) ? cur : null;
}
