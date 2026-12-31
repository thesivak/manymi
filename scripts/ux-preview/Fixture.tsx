"use client";

import { useSearchParams } from "next/navigation";
import { AppShell } from "../../src/components/AppShell";
import { InvoicesClient } from "../../src/components/InvoicesClient";
import { InvoiceDetailClient } from "../../src/components/InvoiceDetailClient";
import { InvoiceEditorClient } from "../../src/components/InvoiceEditorClient";
import { PurchasesClient } from "../../src/components/PurchasesClient";
import { ContactsClient } from "../../src/components/ContactsClient";
import { FinanceClient } from "../../src/components/FinanceClient";
import { company, rows, invoice, editor } from "./data";

// Installed before child effects: only fixture PDFs are allowed through. No auth or DB.
if (typeof window !== "undefined") {
  const fixtureWindow = window as Window & { fixtureFetchInstalled?: boolean };
  if (!fixtureWindow.fixtureFetchInstalled) {
    fixtureWindow.fixtureFetchInstalled = true;
    const originalFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
      if (url.pathname.startsWith("/api/")) {
        if (url.pathname.endsWith("/pdf") || url.pathname.endsWith("/preview-pdf")) {
          return originalFetch("/site/ux-preview/pdf", { signal: init?.signal });
        }
        return Promise.resolve(Response.json({ error: "Ukázková data — zápis je vypnutý." }, { status: 405 }));
      }
      return originalFetch(input, init);
    };
  }
}

export default function Fixture() {
  const view = useSearchParams().get("view") || "sales";
  return <>
    <AppShell activeCompany={company} companies={[company]} todayLabel="Úterý 1. prosince 2026"
      user={{ name: "Mirek Sivák", email: "mirek@example.test", image: null }}>
      {view === "sales" && <InvoicesClient initialRows={rows} initialRecurring={[]} initialTemplates={[]} contacts={[]} />}
      {view === "detail" && <InvoiceDetailClient invoice={invoice} />}
      {view === "form" && <InvoiceEditorClient {...editor} />}
      {view === "purchases" && <PurchasesClient vatStatus="vat_payer" canEdit initialInbox={[]} initialPurchases={rows.map((row) => ({
        ...row, docType: "received_invoice", externalNumber: row.number, supplierName: row.customerName,
        supplierIco: row.customerIco, variableSymbol: "2026001", subtotalMinor: 2000000, vatTotalMinor: 420000,
        vatRegime: "domestic", items: [{ description: row.description, vatClassification: "40-41" }],
      }))} />}
      {view === "finance" && <FinanceClient unpaidInvoices={rows.map((row) => ({ ...row, remainingMinor: row.totalMinor, variableSymbol: "2026001" }))}
        accounts={[]} inboundUrl={`https://app.manymi.cz/api/bank/inbound/${company.id}`} suggestions={{}} audit={[]}
        registers={[]} vouchers={[]} payments={[]} transactions={[{
          id: "fixture-tx", companyId: company.id, bankAccountId: null, direction: "credit", amountMinor: 6851200,
          currency: "CZK", bookedAt: "2026-11-24", counterpartyName: rows[0].customerName, counterpartyAccount: "123456789/0100",
          variableSymbol: "2026001", note: rows[0].description, matchStatus: "unmatched", matchedInvoiceId: null,
          matchedPurchaseId: null, paymentId: null, createdAt: "2026-11-24",
          source: "manual", manualOnly: false, possibleDuplicate: false, importKey: null, sourceKey: null,
        }]} />}
      {view === "contacts" && <ContactsClient initialContacts={rows.map((row) => ({
        id: row.id, name: row.customerName, ico: row.customerIco, dic: "CZ87654321", vatPayer: true,
        street: "Ukázková 123", city: "Praha", zip: "11000", country: "Česká republika", email: row.customerEmail,
        phone: "+420 123 456 789", defaultDueDays: 14, defaultCurrency: null, defaultBankAccountId: null, defaultLanguage: null, note: "", aresVerifiedAt: null,
        stats: { invoiceCount: 3, turnoverMinor: row.totalMinor, unpaidMinor: row.derived.remainingMinor },
      }))} />}
    </AppShell>
  </>;
}
