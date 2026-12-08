import { describe, expect, it } from "vitest";
import { linkablePaymentsFor, normalizeBankAccount, suggestBankMatch, waitingMovementsForDocument, type MatchDocument } from "../bank-matching";
import { parseCsasEmail } from "../csas-email";
import { csasLiveEmail } from "./fixtures/csas-live-email";
import { parseBankCsvStatement } from "../bank-and-inbox";

const document: MatchDocument = {
  id: "advance", companyId: "sro", status: "issued", docType: "proforma", currency: "CZK",
  totalMinor: 35_000_000, paidMinor: 0, variableSymbol: "920260001", counterpartyAccount: "123456789/0800",
};
const movement = {
  companyId: "sro", direction: "credit", currency: "CZK", amountMinor: 35_000_000,
  variableSymbol: "920260001", counterpartyAccount: "123456789/0800",
};
export const csasSample = {
  from: "Česká spořitelna <ceskasporitelna@csas.cz>", subject: "Přišla platba", messageId: "synthetic-payment-1",
  text: `Dobrý den,
Přišla Vám platba na účet.
Částka: 350 000,00 Kč
Na účet: 6755832339/0800
Datum připsání: 1. 12. 2026
Z účtu: 123456789/0800
Plátce: Lubomír Halamík
Variabilní symbol: 920260001
Zpráva pro příjemce: Úhrada zálohy Z920260001
Děkujeme, Česká spořitelna`,
};

describe("account identity and company/currency boundaries", () => {
  it.each([
    ["6755832339/0800", "CZ6608000000006755832339"],
    ["2217426263/0800", "CZ3108000000002217426263"],
    ["19-2000145399/0800", "CZ6508000000192000145399"],
  ])("normalizes %s to %s", (domestic, iban) => {
    expect(normalizeBankAccount(domestic)).toBe(iban);
    expect(normalizeBankAccount(iban.match(/.{1,4}/g)!.join(" "))).toBe(iban);
  });
  it("rejects malformed or invalid-checksum accounts", () => {
    expect(normalizeBankAccount("CZ0008000000006755832339")).toBe("");
    expect(normalizeBankAccount("text 123/0800")).toBe("");
  });
  it("matches the synthetic Z920260001 advance, never another company or currency", () => {
    expect(suggestBankMatch(movement, [document]).invoiceId).toBe("advance");
    expect(suggestBankMatch(movement, [{ ...document, companyId: "osvc" }]).invoiceId).toBeNull();
    expect(suggestBankMatch(movement, [{ ...document, currency: "EUR" }]).invoiceId).toBeNull();
    expect(suggestBankMatch({ ...movement, currency: "EUR" }, [{ ...document, currency: "EUR" }]).invoiceId).toBe("advance");
  });
});

describe("ranking and manual fallback", () => {
  it("allows partial and excess payments for a unique VS", () => {
    for (const amountMinor of [100, 40_000_000]) expect(suggestBankMatch({ ...movement, amountMinor }, [document]).invoiceId).toBe("advance");
  });
  it("prioritizes VS over an unrelated exact amount", () => {
    expect(suggestBankMatch({ ...movement, amountMinor: 100 }, [document, { ...document, id: "other", variableSymbol: "123", totalMinor: 100 }]).invoiceId).toBe("advance");
  });
  it("uses remaining amount, then equivalent counterparty IBAN to break duplicate VS ties", () => {
    const docs = [document, { ...document, id: "other", paidMinor: 10 }];
    expect(suggestBankMatch(movement, docs).invoiceId).toBe("advance");
    const iban = normalizeBankAccount(movement.counterpartyAccount);
    expect(suggestBankMatch({ ...movement, counterpartyAccount: iban }, [document, { ...document, id: "other", counterpartyAccount: "999999/0800" }]).invoiceId).toBe("advance");
  });
  it("retains ambiguity and does not choose by array order", () => {
    const decision = suggestBankMatch(movement, [document, { ...document, id: "other" }]);
    expect(decision.invoiceId).toBeNull();
    expect(decision.suggestions).toHaveLength(2);
  });
  it("uses a unique exact amount without VS but never falls back from a conflicting VS", () => {
    expect(suggestBankMatch({ ...movement, variableSymbol: "" }, [document]).invoiceId).toBe("advance");
    expect(suggestBankMatch({ ...movement, variableSymbol: "123" }, [document]).invoiceId).toBeNull();
    expect(suggestBankMatch({ ...movement, variableSymbol: "0920260001" }, [document]).invoiceId).toBe("advance");
  });
  it.each(["draft", "cancelled"])("excludes %s documents", (status) => {
    expect(suggestBankMatch(movement, [{ ...document, status }]).invoiceId).toBeNull();
  });
  it.each(["quote", "tax_document", "credit_note"])("excludes %s", (docType) => {
    expect(suggestBankMatch(movement, [{ ...document, docType }]).invoiceId).toBeNull();
  });
  it("excludes paid documents and outgoing payments", () => {
    expect(suggestBankMatch(movement, [{ ...document, paidMinor: document.totalMinor }]).invoiceId).toBeNull();
    expect(suggestBankMatch({ ...movement, direction: "debit" }, [document]).invoiceId).toBeNull();
  });
});

describe("ČS notification parser (synthetic and redacted live templates)", () => {
  it("parses the verified live ČS notification format", () => {
    expect(parseCsasEmail(csasLiveEmail)).toMatchObject({
      creditedAccount: "CZ6608000000006755832339", amountMinor: 35_000_000,
      currency: "CZK", bookedAt: "2026-12-01", variableSymbol: "920260001",
      counterpartyAccount: "123456789/0800", note: "Úhrada zálohy",
    });
  });
  it("prefers the account-currency amount over transaction and legacy amounts", () => {
    const text = csasLiveEmail.text.replace("Částka v měně transakce: 350 000,00 Kč", "Částka: 100,00 USD\nČástka v měně transakce: 200,00 EUR");
    expect(parseCsasEmail({ ...csasLiveEmail, text })).toMatchObject({ amountMinor: 35_000_000, currency: "CZK" });
  });
  it.each([
    ["Částka v měně transakce: 200,00 EUR", 20_000, "EUR"],
    ["Částka: 100,00 USD", 10_000, "USD"],
    ["", 35_000_000, "CZK"],
  ])("falls back to %s before the narrative amount", (amount, amountMinor, currency) => {
    const text = csasLiveEmail.text.replace(/^Částka v měně .*$/gm, "") + `\n${amount}`;
    expect(parseCsasEmail({ ...csasLiveEmail, text })).toMatchObject({ amountMinor, currency });
  });
  it.each([
    { text: csasLiveEmail.text.replace("Částka v měně účtu: 350 000,00 Kč", "Částka v měně účtu: neplatná") },
    { text: csasLiveEmail.text.replace("1. 12. 2026 06:59", "31. 11. 2026 06:59") },
    { text: csasLiveEmail.text.replace("Číslo účtu protistrany: 123456789/0800", "Číslo účtu protistrany: neplatný") },
    { text: csasLiveEmail.text.replace("Číslo účtu: 6755832339/0800", "").replace("na účet  6755832339/0800", "") },
  ])("rejects malformed or incomplete live fields %j", (change) => {
    expect(() => parseCsasEmail({ ...csasLiveEmail, ...change })).toThrow();
  });
  it("extracts credited account, amount, VS, date, sender account and message", () => {
    expect(parseCsasEmail(csasSample)).toMatchObject({
      creditedAccount: "CZ6608000000006755832339", amountMinor: 35_000_000,
      currency: "CZK", variableSymbol: "920260001", bookedAt: "2026-12-01",
      counterpartyAccount: "123456789/0800", counterpartyName: "Lubomír Halamík",
      note: "Úhrada zálohy Z920260001",
    });
  });
  it("handles EUR, NBSP, IBANs, alternate labels, CRLF and absent optional fields", () => {
    const email = { ...csasSample, text: "Částka: 1\u00a0234,56 EUR\r\nÚčet příjemce: CZ31 0800 0000 0022 1742 6263\r\nDatum zaúčtování: 2026-12-01\r\nÚčet plátce: DE89370400440532013000" };
    expect(parseCsasEmail(email)).toMatchObject({ amountMinor: 123456, currency: "EUR", creditedAccount: "CZ3108000000002217426263", variableSymbol: "" });
  });
  it.each([
    { from: "attacker@example.com" }, { subject: "Odešla platba" },
    { text: csasSample.text.replace("1. 12. 2026", "31. 11. 2026") },
    { text: csasSample.text.replace("Částka: 350 000,00 Kč", "Zůstatek: 350 000,00 Kč") },
    { text: csasSample.text.replace("Na účet: 6755832339/0800", "") },
    { text: csasSample.text.replace("920260001\n", "ABC123\n") },
  ])("rejects untrusted or incomplete input %j", (change) => {
    expect(() => parseCsasEmail({ ...csasSample, ...change })).toThrow();
  });
});

describe("strict CSV fallback", () => {
  it("reads quoted delimiters, multiline messages and escaped quotes", () => {
    const [row] = parseBankCsvStatement('Datum;Částka;Měna;VS;Protiúčet;Název protiúčtu;Poznámka\n1.12.2026;1234,56;EUR;;2217426263/0800;"Firma; s.r.o.";"První řádek\nDruhý ""citát"""');
    expect(row).toMatchObject({ amountMinor: 123456, currency: "EUR", counterpartyName: "Firma; s.r.o.", note: 'První řádek\nDruhý "citát"' });
  });
  it.each([
    "Datum;Částka;Měna\n31.11.2026;100;CZK",
    'Datum;Částka;Měna\n1.12.2026;100;"CZK',
    "Datum;Částka;Měna\n1.12.2026;100xx;CZK",
    "Datum;Částka\n1.12.2026;100",
  ])("rejects bad rows instead of guessing %s", (text) => expect(() => parseBankCsvStatement(text)).toThrow());
});


describe("review regression guards", () => {
  it("does not book amount-only payments with unknown or conflicting payer accounts", () => {
    expect(suggestBankMatch({ ...movement, variableSymbol: "", counterpartyAccount: "111/0800" }, [document]).invoiceId).toBeNull();
    expect(suggestBankMatch({ ...movement, variableSymbol: "", counterpartyAccount: "" }, [document]).invoiceId).toBeNull();
  });
  it("does not book VS-only partials or contradicting accounts", () => {
    expect(suggestBankMatch({ ...movement, amountMinor: 100, counterpartyAccount: "111/0800" }, [document]).invoiceId).toBeNull();
    expect(suggestBankMatch({ ...movement, amountMinor: 100, counterpartyAccount: "" }, [document]).invoiceId).toBeNull();
    expect(suggestBankMatch({ ...movement, counterpartyAccount: "111/0800" }, [document]).invoiceId).toBeNull();
  });
  it("does not auto-match duplicate canonical VS without known counterparty account", () => {
    const decision = suggestBankMatch(
      { ...movement, variableSymbol: "20260001", amountMinor: 50_000, counterpartyAccount: "" },
      [
        { ...document, id: "inv-a", variableSymbol: "020260001", totalMinor: 100_000, counterpartyAccount: "" },
        { ...document, id: "inv-b", variableSymbol: "20260001", totalMinor: 50_000, counterpartyAccount: "" },
      ],
    );
    expect(decision.invoiceId).toBeNull();
    expect(decision.suggestions).toHaveLength(2);
  });
  it("prefers booking date over due date and rejects ambiguous date headers", () => {
    expect(parseBankCsvStatement("Datum splatnosti;Datum zaúčtování;Částka;Měna\n1.1.2026;3.12.2026;100;CZK")[0].bookedAt).toBe("2026-12-03");
    expect(() => parseBankCsvStatement("Datum splatnosti;Částka;Měna\n1.1.2026;100;CZK")).toThrow();
    expect(() => parseBankCsvStatement("Datum zaúčtování;Datum připsání;Částka;Měna\n1.12.2026;2.12.2026;100;CZK")).toThrow();
  });
});

describe("linking a late bank movement to an existing manual payment", () => {
  const manual = { id: "p1", amountMinor: 35_000_000, currency: "CZK", paidAt: "2026-12-02", variableSymbol: "920260001", label: "Z920260001" };
  const credit = { direction: "credit", amountMinor: 35_000_000, currency: "czk", variableSymbol: "0920260001" };

  it("offers only payments with the same amount and currency, VS match first", () => {
    const other = { ...manual, id: "p0", variableSymbol: "111", paidAt: "2026-12-05" };
    expect(linkablePaymentsFor(credit, [other, manual]).map((p) => p.id)).toEqual(["p1", "p0"]);
    expect(linkablePaymentsFor({ ...credit, amountMinor: 1 }, [manual])).toEqual([]);
    expect(linkablePaymentsFor({ ...credit, currency: "EUR" }, [manual])).toEqual([]);
    expect(linkablePaymentsFor({ ...credit, direction: "debit" }, [manual])).toEqual([]);
  });

  it("finds unmatched incoming movements waiting for a document by canonical VS and currency", () => {
    const base = { id: "m1", direction: "credit", matchStatus: "unmatched", paymentId: null, currency: "CZK", variableSymbol: "0920260001" };
    const doc = { currency: "czk", variableSymbol: "920260001" };
    expect(waitingMovementsForDocument(doc, [base]).map((m) => m.id)).toEqual(["m1"]);
    expect(waitingMovementsForDocument(doc, [{ ...base, matchStatus: "ignored" }])).toEqual([]);
    expect(waitingMovementsForDocument(doc, [{ ...base, matchStatus: "matched", paymentId: "p" }])).toEqual([]);
    expect(waitingMovementsForDocument(doc, [{ ...base, direction: "debit" }])).toEqual([]);
    expect(waitingMovementsForDocument(doc, [{ ...base, currency: "EUR" }])).toEqual([]);
    expect(waitingMovementsForDocument({ ...doc, variableSymbol: "" }, [{ ...base, variableSymbol: "" }])).toEqual([]);
  });
});
