import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { bankAccounts, type BankAccount } from "@/db/schema";
import { accountCurrency, formattedAccountNumber } from "./bank-account-choice";
import { normalizeCurrencyCode, unsupportedCurrencyMessage } from "./currencies";

export class ContactDefaultsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContactDefaultsError";
  }
}

/**
 * Ověří výchozí měnu a účet odběratele (webové API i MCP). Vrací jen zadaná pole; `null` pole
 * vymaže. Účet musí patřit firmě a, je-li zadaná i měna, být v té měně. Samotný účet bez měny
 * určuje i měnu nových dokladů (`resolveDocumentCurrency`).
 */
export async function resolveContactDefaults(
  companyId: string,
  input: { defaultCurrency?: string | null; defaultBankAccountId?: string | null },
  existing?: { defaultCurrency: string | null; defaultBankAccountId: string | null },
): Promise<{ defaultCurrency?: string | null; defaultBankAccountId?: string | null; bankAccount?: BankAccount | null }> {
  const out: { defaultCurrency?: string | null; defaultBankAccountId?: string | null; bankAccount?: BankAccount | null } = {};

  if (input.defaultCurrency !== undefined) {
    const raw = (input.defaultCurrency ?? "").trim();
    if (!raw) {
      out.defaultCurrency = null;
    } else {
      const cur = normalizeCurrencyCode(raw);
      if (!cur) throw new ContactDefaultsError(unsupportedCurrencyMessage(raw));
      out.defaultCurrency = cur;
    }
  }

  let account: BankAccount | null | undefined;
  if (input.defaultBankAccountId !== undefined) {
    const id = (input.defaultBankAccountId ?? "").trim();
    if (!id) {
      out.defaultBankAccountId = null;
      account = null;
    } else {
      const [row] = await db
        .select()
        .from(bankAccounts)
        .where(and(eq(bankAccounts.id, id), eq(bankAccounts.companyId, companyId)));
      if (!row) throw new ContactDefaultsError("Výchozí bankovní účet nepatří do aktivní firmy.");
      out.defaultBankAccountId = row.id;
      account = row;
    }
    out.bankAccount = account;
  }

  const finalCurrency = out.defaultCurrency !== undefined ? out.defaultCurrency : (existing?.defaultCurrency ?? null);
  const finalAccountId =
    out.defaultBankAccountId !== undefined ? out.defaultBankAccountId : (existing?.defaultBankAccountId ?? null);
  if (finalCurrency && finalAccountId) {
    if (account === undefined) {
      const [row] = await db
        .select()
        .from(bankAccounts)
        .where(and(eq(bankAccounts.id, finalAccountId), eq(bankAccounts.companyId, companyId)));
      account = row ?? null;
    }
    if (account && accountCurrency(account) !== finalCurrency) {
      throw new ContactDefaultsError(
        `Výchozí účet ${formattedAccountNumber(account)} je v měně ${accountCurrency(account)}, výchozí měna odběratele je ${finalCurrency}. Zvolte účet v měně ${finalCurrency}, nebo jinou měnu.`,
      );
    }
  }
  return out;
}
