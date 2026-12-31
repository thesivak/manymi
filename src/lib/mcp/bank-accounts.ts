import { eq } from "drizzle-orm";
import { db } from "@/db";
import { bankAccounts, type BankAccount, type Company } from "@/db/schema";
import {
  accountCurrency,
  accountIban,
  bankCurrencyMismatch,
  chooseDocumentBankAccount,
  formattedAccountNumber,
  matchBankAccountRef,
  sortBankAccounts,
  type BankAccountSelection,
} from "@/lib/domain/bank-account-choice";
import { formatIban } from "@/lib/domain/czech";
import type { McpToolDef } from "./server";

export type { BankAccountSelection };

export const BANK_ACCOUNT_ARG_DESCRIPTION =
  "Bankovní účet firmy pro platbu a QR: id účtu z list_bank_accounts, číslo účtu (např. 2217426263/0800) nebo IBAN (mezery nevadí). " +
  "Účet musí patřit firmě API klíče, jinak je to chyba.";

/** Pořadí výběru účtu bez bankAccount; stejné jako v editoru dokladu. */
export const BANK_ACCOUNT_PRIORITY_TEXT =
  "výslovný bankAccount > výchozí účet odběratele (kontakt; i když je v jiné měně než doklad, pak vrátí varování) > výchozí účet firmy, je-li v měně dokladu > jiný účet firmy v měně dokladu (i CZK; přednost má stejná banka jako výchozí účet, pak nejstarší) > výchozí účet firmy";

export const LIST_BANK_ACCOUNTS_TOOL: McpToolDef = {
  name: "list_bank_accounts",
  description:
    "Vypíše bankovní účty firmy (id, název, číslo účtu, IBAN, SWIFT, měna, výchozí). " +
    "Id, číslo účtu nebo IBAN se předává jako bankAccount do create_invoice a update_invoice_draft, nebo jako defaultBankAccount do create_contact / update_contact. " +
    `Pořadí výběru účtu na dokladu: ${BANK_ACCOUNT_PRIORITY_TEXT}.`,
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};

/** Účty firmy v pořadí jako v Nastavení (výchozí první, pak nejstarší). */
export async function loadCompanyBankAccounts(companyId: string): Promise<BankAccount[]> {
  const rows = await db.select().from(bankAccounts).where(eq(bankAccounts.companyId, companyId));
  return sortBankAccounts(rows);
}

/** Najde účet firmy podle id / čísla / IBAN; firma bez účtů = srozumitelná chyba. */
export async function findCompanyBankAccount(company: Pick<Company, "id">, ref: string): Promise<BankAccount> {
  const accounts = await loadCompanyBankAccounts(company.id);
  if (accounts.length === 0) {
    throw new Error("Firma nemá v Nastavení žádný bankovní účet, bankovní účet nelze zadat.");
  }
  return matchBankAccountRef(accounts, ref);
}

/** Výběr účtu pro doklad: výslovný `bankAccount`, jinak výchozí odběratele, podle měny, výchozí. */
export async function resolveDocumentBankAccount(
  company: Pick<Company, "id">,
  ref: string | undefined,
  params: { currency: string; contactDefaultBankAccountId?: string | null },
): Promise<{ account: BankAccount | null; selection: BankAccountSelection; warnings: string[] }> {
  const { account, selection } =
    ref !== undefined
      ? { account: await findCompanyBankAccount(company, ref), selection: "explicit" as const }
      : chooseDocumentBankAccount(await loadCompanyBankAccounts(company.id), params);
  const mismatch = account ? bankCurrencyMismatch(account, selection, params.currency) : null;
  return { account, selection, warnings: mismatch ? [mismatch] : [] };
}

/** Volitelný textový argument s účtem (validace typu před dotazem do DB). */
export function optionalBankAccountArg(args: Record<string, unknown>, key = "bankAccount"): string | undefined {
  const v = args[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string") {
    throw new Error(
      `Argument ${key} musí být text (id, číslo účtu nebo IBAN). Pro automatický výběr účtu ho vynechte, null není povolený.`,
    );
  }
  if (!v.trim()) throw new Error(`Argument ${key} nesmí být prázdný.`);
  return v.trim();
}

export function bankAccountSummary(acc: BankAccount) {
  const iban = accountIban(acc);
  return {
    id: acc.id,
    label: acc.label,
    accountNumber: formattedAccountNumber(acc),
    iban,
    ibanFormatted: iban ? formatIban(iban) : "",
    swift: acc.swift,
    currency: accountCurrency(acc),
    isDefault: acc.isDefault,
  };
}

export async function listBankAccounts(company: Pick<Company, "id">, args: Record<string, unknown>) {
  const unknown = Object.keys(args);
  if (unknown.length > 0) throw new Error(`Neznámý argument: ${unknown.join(", ")}. Nástroj nemá argumenty.`);
  const accounts = await loadCompanyBankAccounts(company.id);
  return { count: accounts.length, bankAccounts: accounts.map(bankAccountSummary) };
}
