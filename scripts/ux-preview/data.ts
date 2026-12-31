import type { ComponentProps } from "react";
import type { InvoiceDetailClient } from "../../src/components/InvoiceDetailClient";
import type { InvoiceEditorProps } from "../../src/components/InvoiceEditorClient";
import type { InvoiceListRow } from "../../src/components/InvoicesClient";
import { deriveInvoiceStatus } from "../../src/lib/domain/invoice-status";

export const company = {
  id: "fixture-company", name: "Studio Ukázka s.r.o.", ico: "12345679",
  dic: "CZ12345679", vatPayer: true, vatPeriod: "monthly",
};
const supplier = { ...company, street: "Ukázková 12", city: "Praha", zip: "11000", email: "studio@example.test" };
const customer = { ...supplier, name: "Kreativní a technologické studio Dlouhý název společnosti s.r.o.", ico: "87654321" };
const bank = { accountNumber: "123456789/0100", iban: "CZ6508000000192000145399", swift: "GIBACZPX" };
export const rows: InvoiceListRow[] = ["issued", "issued", "draft", "issued", "cancelled"].map((status, index) => {
  const row = {
    id: `fixture-${index}`, docType: "proforma" as const, number: `Z-2026-00${index + 1}`,
    description: "Návrh a realizace zákaznického portálu — dlouhý popis zakázky, který nesmí roztahovat řádek",
    status, quoteStatus: "open", issueDate: "2026-11-24", dueDate: index === 0 ? "2026-11-20" : "2026-12-15",
    currency: "CZK", exchangeRateMilli: 1000, totalMinor: index === 0 ? 6851200 : 2420000,
    paidMinor: index === 3 ? 2420000 : 0, exportedAt: null,
    customerName: index === 0 ? customer.name : ["", "Ateliér Novák", "Petra Malá", "Studio Sever", "Obchodní společnost s.r.o."][index],
    customerIco: customer.ico, customerEmail: "customer@example.test",
  };
  return { ...row, derived: deriveInvoiceStatus(row, "2026-12-01") };
});
export const invoice: ComponentProps<typeof InvoiceDetailClient>["invoice"] = {
  ...rows[0], printLanguage: "cs", priceType: "without_vat", proformaDeductionMinor: 0,
  duzp: "2026-11-24", paymentMethod: "bank_transfer", variableSymbol: "2026001", constantSymbol: "0308",
  discountPercent: 0, vatMode: "standard", roundToWhole: false, showQr: false, spaydString: "",
  noteBefore: "Záloha na realizaci zákaznického portálu.", noteAfter: "Děkujeme za spolupráci.",
  supplier, customer, bank,
  items: [{ description: "Návrh a realizace portálu", quantityMilli: 1000, unit: "ks", unitPriceMinor: 5662149, vatRate: 21 }],
  payments: [], attachments: [], emails: [],
};
export const editor: InvoiceEditorProps = {
  mode: "create", supplier,
  contacts: [
    { id: "fixture-contact-cz", name: "Ateliér Novák", ico: "87654321", dic: "CZ87654321", vatPayer: true,
      street: "Dlouhá 1", city: "Brno", zip: "60200", country: "CZ", email: "novak@example.test", defaultDueDays: 14 },
    { id: "fixture-contact-eur", name: "Zahraniční odběratel B.V.", ico: "", dic: "NL123456789B01", vatPayer: true,
      street: "Keizersgracht 1", city: "Amsterdam", zip: "1015", country: "NL", email: "billing@example.test",
      defaultDueDays: 30, defaultCurrency: "EUR", defaultBankAccountId: "fixture-bank-eur" },
  ],
  bankAccounts: [
    { id: "fixture-bank-czk", label: "Hlavní účet", accountNumber: bank.accountNumber, bankCode: "0100",
      iban: bank.iban, swift: bank.swift, currency: "CZK", isDefault: true, createdAt: "2026-01-01T00:00:00.000Z" },
    { id: "fixture-bank-eur", label: "Eurový účet", accountNumber: "2217426263/0800", bankCode: "0800",
      iban: "CZ3108000000002217426263", swift: "GIBACZPX", currency: "EUR", isDefault: false, createdAt: "2026-02-01T00:00:00.000Z" },
  ],
  sequences: [{ id: "fixture-sequence", name: "Faktury 2026", prefix: "", year: 2026, padding: 4, separator: "-", pattern: "yyyy-n", nextFormatted: "2026-0006" }],
  initialData: {
    docType: "invoice", sequenceId: "fixture-sequence", number: "2026-0006", contactId: "", customer,
    issueDate: invoice.issueDate, duzp: invoice.duzp, dueDate: "2026-12-15", dueDays: 14,
    paymentMethod: "bank_transfer", bankAccountId: "fixture-bank-czk", bankAccountNumber: bank.accountNumber,
    bankIban: bank.iban, bankSwift: bank.swift, variableSymbol: "20260006", constantSymbol: "0308", orderNumber: "",
    discountPercent: 0, currency: "CZK", vatMode: "standard", roundToWhole: false, showQr: false,
    noteBefore: "", noteAfter: invoice.noteAfter,
    items: [{ id: "fixture-item", description: "Návrh a realizace portálu", quantityStr: "1", unit: "ks", unitPriceStr: "56621,49", vatRate: 21 }],
  },
};
