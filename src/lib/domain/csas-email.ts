import type { ParsedBankRow } from "./bank-and-inbox";
import { parseCzechAmountToMinor } from "./money";
import { normalizeBankAccount, parseBankDate } from "./bank-matching";

export interface BankEmail {
  from: string;
  subject: string;
  text: string;
  messageId: string;
}

/** Plain-text ČS notifications. Fail closed if essential fields are missing. */
export function parseCsasEmail(email: BankEmail): ParsedBankRow & { creditedAccount: string } {
  const sender = email.from.trim().match(/^(?:[^<>\r\n]*<)?(ceskasporitelna@csas\.cz)>?$/i);
  if (!sender || !/^Přišla platba(?:\s|$)/i.test(email.subject.trim())) {
    throw new Error("Nejde o oznámení příchozí platby České spořitelny.");
  }
  const text = email.text.replace(/\u00a0|\u202f/g, " ").replace(/\r/g, "");
  const field = (label: string) => text.match(new RegExp(`^(?:${label})\\s*:\\s*(.+)$`, "im"))?.[1]?.trim() ?? "";
  const amountText = field("Částka v měně účtu") || field("Částka v měně transakce") ||
    field("Částka|Připsaná částka|Příchozí platba") ||
    text.match(/(?:(?:připsán[ao]|přišla)\s+(?:částka|platba)|dorazila\s+platba\s+ve\s+výši)\s+([\d ,.]+\s*(?:CZK|Kč|EUR|USD|GBP))/i)?.[1] || "";
  const amountMatch = amountText.match(/^([\d ]+(?:[,.]\d{2})?)\s*(CZK|Kč|[A-Z]{3})$/i);
  if (!amountMatch) throw new Error("V oznámení chybí jednoznačná částka a měna.");
  const amountMinor = parseCzechAmountToMinor(amountMatch[1]);
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) throw new Error("Neplatná částka platby.");
  const rawAccount = field("Připsáno na účet|Připsáno na účtu|Na účet|Na účtu|Účet příjemce|Váš účet|Číslo účtu") ||
    text.match(/na (?:váš )?účet\s+((?:[A-Z]{2}\d{2}[\d ]{20,30})|(?:\d{1,6}-)?\d{1,10}\/\d{4})/i)?.[1] || "";
  const creditedAccount = normalizeBankAccount(rawAccount);
  if (!creditedAccount) throw new Error("V oznámení chybí platný účet příjemce.");
  const rawDate = field("Datum připsání|Datum zaúčtování|Datum a čas platby|Datum platby|Datum") ||
    text.match(/\bdne\s+(\d{1,2}\.\s*\d{1,2}\.\s*\d{4})/i)?.[1] || "";
  const variableSymbol = field("Variabilní symbol|VS");
  if (variableSymbol && !/^\d{1,10}$/.test(variableSymbol)) throw new Error("Neplatný variabilní symbol.");
  const counterpartyAccount = field("Z účtu|Z účtu plátce|Účet plátce|Protiúčet|Číslo protiúčtu|Číslo účtu protistrany");
  if (counterpartyAccount && !normalizeBankAccount(counterpartyAccount)) throw new Error("Neplatný účet plátce.");
  return {
    bookedAt: parseBankDate(rawDate), direction: "credit", amountMinor,
    currency: /^Kč$/i.test(amountMatch[2]) ? "CZK" : amountMatch[2].toUpperCase(),
    creditedAccount, counterpartyAccount,
    variableSymbol,
    counterpartyName: field("Název protiúčtu|Název účtu plátce|Plátce|Odesílatel"),
    note: field("Zpráva pro příjemce|Zpráva|Poznámka"),
  };
}
