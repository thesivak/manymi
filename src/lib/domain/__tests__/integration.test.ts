import crypto from "node:crypto";
import { describe, it, expect, vi } from "vitest";
import { and, asc, eq, sql } from "drizzle-orm";
import { lookupAresByIco } from "../ares";
import { calculateInvoiceTotals } from "../money";
import { db, ensureDatabaseReady } from "@/db";
import {
  bankTransactions,
  cashRegisters,
  cashVouchers,
  catalogItems,
  companies,
  companyMemberships,
  contacts,
  documentAuditEvents,
  invoiceAdvanceDeductions,
  invoiceItems,
  invoices,
  numberSequences,
  paymentAllocations,
  payments,
  purchases,
  stockMovements,
  userPreferences,
} from "@/db/schema";
import { switchActiveCompany } from "@/lib/auth";
import {
  cancelIssuedDocument,
  checkIssuedDocumentDeletable,
  convertToInvoiceDraft,
  createCorrectiveDocumentDraft,
  createOrIssueDocument,
  deleteDocument,
  DocumentDomainError,
  issueAdvanceTaxDocument,
  reconcileProformaTaxDocsToSlots,
  updateOrIssueDraft,
} from "../documents";
import { buildIsdocXml, buildPohodaXml } from "../exports";
import { checkDailyCashLimit } from "../cash-limit";
import {
  lockInvoice,
  materializeLegacyPurchasePaymentIfNeeded,
  recordInvoicePayment,
  reverseInvoicePayment,
  SettlementError,
} from "../settlement";
import { normalizeVs } from "../bank-matching";
import { executeImportBundle } from "@/lib/import/runner";
import { deterministicImportUuid, manymiImportBundleSchema } from "@/lib/import/bundle";
import { unpairBankTransaction } from "@/lib/bank-service";

// Bez živé ČNB: při jejím výpadku čeká každý dotaz 6 s a průchod by překročil timeout testu.
// Mockuje se celý překlad kurzu (ne fetch), aby se smyšlený kurz nezapsal do cache `cnb_rates`.
vi.mock("../cnb", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../cnb")>();
  const resolveCnbQuoteForDate: typeof actual.resolveCnbQuoteForDate = async (currency, isoDate) => {
    if (currency === "CZK") return actual.resolveCnbQuoteForDate(currency, isoDate);
    if (currency !== "EUR") {
      throw new actual.CnbRateError(`Měna ${currency} není v denním kurzovním lístku ČNB.`, 400);
    }
    return {
      currency,
      amount: 1,
      rate: "25.000",
      rateNumeric: 25,
      perUnit: 25,
      publishedDate: isoDate,
      listNumber: "1",
    };
  };
  return { ...actual, resolveCnbQuoteForDate };
});

describe("sleva na fakturu a složené DPH výpočty", () => {
  it("správně aplikuje 10% slevu před výpočtem DPH ve dvou sazbách", () => {
    const totals = calculateInvoiceTotals({
      vatMode: "standard",
      roundToWhole: false,
      discountPercent: 10,
      items: [
        { quantityMilli: 1000, unitPriceMinor: 100000, vatRate: 21 }, // 1000 -> 900 + 189 DPH
        { quantityMilli: 2000, unitPriceMinor: 50000, vatRate: 12 }, // 1000 -> 900 + 108 DPH
      ],
    });
    expect(totals.rawSubtotalMinor).toBe(200000);
    expect(totals.discountMinor).toBe(20000);
    expect(totals.subtotalMinor).toBe(180000);
    expect(totals.vatTotalMinor).toBe(29700);
    expect(totals.totalMinor).toBe(209700);
  });
});

describe("živé veřejné ARES REST API (MFČR)", () => {
  it("načte reálný subjekt z ARES podle platného IČO", async () => {
    const subject = await lookupAresByIco("27082440");
    expect(subject.ico).toBe("27082440");
    expect(subject.name.toLowerCase()).toContain("alza");
    expect(subject.dic).toBe("CZ27082440");
    expect(subject.vatPayer).toBe(true);
    expect(subject.city.length).toBeGreaterThan(0);
  }, 15000);

  it("odmítne neplatné IČO ještě před voláním ARES", async () => {
    await expect(lookupAresByIco("27082441")).rejects.toThrow(/kontrolní součet/);
  });
});

describe("Supabase PostgreSQL end-to-end doménový průchod", () => {
  const hasPg = Boolean(process.env.DATABASE_URL?.startsWith("postgres"));

  it.skipIf(!hasPg)(
    "vytvoří firmu, kontakt, fakturu, částečnou i plnou úhradu a čistě uklidí",
    async () => {
      await ensureDatabaseReady();
      const now = new Date().toISOString();
      const companyId = `test-co-${crypto.randomUUID()}`;
      const contactId = `test-ct-${crypto.randomUUID()}`;
      const invoiceId = `test-inv-${crypto.randomUUID()}`;
      const paymentId = `test-pay-${crypto.randomUUID()}`;

      try {
        await db.insert(companies).values({
          id: companyId,
          name: "Test CleanRoom s.r.o.",
          ico: "27082440",
          dic: "CZ27082440",
          vatPayer: true,
          createdAt: now,
          updatedAt: now,
        });

        await db.insert(contacts).values({
          id: contactId,
          companyId,
          name: "Test Odběratel s.r.o.",
          ico: "00006947",
          createdAt: now,
          updatedAt: now,
        });

        await db.insert(invoices).values({
          id: invoiceId,
          companyId,
          contactId,
          number: "2026-9999",
          status: "issued",
          issueDate: "2026-11-24",
          duzp: "2026-11-24",
          dueDate: "2026-12-08",
          supplierSnapshotJson: JSON.stringify({ name: "Test CleanRoom s.r.o." }),
          customerSnapshotJson: JSON.stringify({ name: "Test Odběratel s.r.o." }),
          bankSnapshotJson: JSON.stringify({ accountNumber: "19-2000145399/0800" }),
          subtotalMinor: 100000,
          vatTotalMinor: 21000,
          roundingMinor: 0,
          totalMinor: 121000,
          paidMinor: 0,
          createdAt: now,
          updatedAt: now,
        });

        await db.insert(invoiceItems).values({
          id: crypto.randomUUID(),
          invoiceId,
          position: 0,
          description: "Konzultace",
          quantityMilli: 1000,
          unit: "ks",
          unitPriceMinor: 100000,
          vatRate: 21,
          subtotalMinor: 100000,
          vatMinor: 21000,
          totalMinor: 121000,
        });

        await db.insert(payments).values({
          id: paymentId,
          companyId,
          amountMinor: 50000,
          paidAt: "2026-11-24",
          createdAt: now,
        });

        await db.insert(paymentAllocations).values({
          id: crypto.randomUUID(),
          paymentId,
          invoiceId,
          amountMinor: 50000,
          createdAt: now,
        });

        const [saved] = await db
          .select()
          .from(invoices)
          .where(eq(invoices.id, invoiceId));
        expect(saved.number).toBe("2026-9999");
        expect(saved.totalMinor).toBe(121000);
      } finally {
        // Cascade deletes contacts, invoices, items, payments, allocations
        await db.delete(companies).where(eq(companies.id, companyId));
      }
    },
    20000,
  );

  it.skipIf(!hasPg)(
    "umožní jednomu uživateli vlastnit více firem (OSVČ + s.r.o.), přepínat mezi nimi a izolovat data",
    async () => {
      await ensureDatabaseReady();
      const now = new Date().toISOString();
      const userId = `test-user-${crypto.randomUUID()}`;
      const osvcId = `test-osvc-${crypto.randomUUID()}`;
      const sroId = `test-sro-${crypto.randomUUID()}`;

      try {
        await db.insert(companies).values([
          {
            id: osvcId,
            name: "Mirek Sivák — OSVČ",
            ico: "12345679",
            vatPayer: false,
            vatPeriod: "none",
            createdAt: now,
            updatedAt: now,
          },
          {
            id: sroId,
            name: "Sivák Studio s.r.o.",
            ico: "27082440",
            dic: "CZ27082440",
            vatPayer: true,
            vatPeriod: "monthly",
            createdAt: now,
            updatedAt: now,
          },
        ]);

        await db.insert(companyMemberships).values([
          { id: crypto.randomUUID(), companyId: osvcId, userId, role: "owner", createdAt: now },
          { id: crypto.randomUUID(), companyId: sroId, userId, role: "owner", createdAt: now },
        ]);

        const switchedToOsvc = await switchActiveCompany(userId, osvcId);
        expect(switchedToOsvc).toBe(true);
        const [pref1] = await db
          .select()
          .from(userPreferences)
          .where(eq(userPreferences.userId, userId));
        expect(pref1.activeCompanyId).toBe(osvcId);

        const switchedToSro = await switchActiveCompany(userId, sroId);
        expect(switchedToSro).toBe(true);
        const [pref2] = await db
          .select()
          .from(userPreferences)
          .where(eq(userPreferences.userId, userId));
        expect(pref2.activeCompanyId).toBe(sroId);

        const switchedToUnauthorized = await switchActiveCompany(
          userId,
          `foreign-${crypto.randomUUID()}`,
        );
        expect(switchedToUnauthorized).toBe(false);
      } finally {
        await db.delete(userPreferences).where(eq(userPreferences.userId, userId));
        await db.delete(companies).where(eq(companies.id, osvcId));
        await db.delete(companies).where(eq(companies.id, sroId));
      }
    },
    20000,
  );

  it.skipIf(!hasPg)(
    "Council R2 DB integrace: kanonický VS, bankovní validace, vyúčtovaná záloha bez příznaku, stornovaná záloha a dělení plateb dle DUZP",
    async () => {
      await ensureDatabaseReady();
      const companyId = crypto.randomUUID();
      const now = new Date().toISOString();
      try {
        await db.insert(companies).values({
          id: companyId,
          name: "Council R2 Test s.r.o.",
          ico: "08765430",
          dic: "CZ08765430",
          vatPayer: true,
          vatStatus: "vat_payer",
          vatPeriod: "monthly",
          street: "Testovací 1",
          city: "Praha",
          zip: "11000",
          country: "Česká republika",
          registryNote: "Zapsáno v obchodním rejstříku, sp. zn. C 12345/MSPH",
          createdAt: now,
          updatedAt: now,
        });
        const [company] = await db.select().from(companies).where(eq(companies.id, companyId));

        // 1. Nekonzistentní český účet + cizí DE IBAN je odmítnut již při vystavení
        await expect(
          createOrIssueDocument({
            company,
            action: "issue",
            docType: "invoice",
            customer: { name: "Odběratel s.r.o.", street: "A 1", city: "Praha", zip: "11000" },
            issueDate: "2026-06-10",
            duzp: "2026-06-10",
            dueDate: "2026-06-24",
            paymentMethod: "bank_transfer",
            bankAccountNumber: "19-2000145399/0800",
            bankIban: "DE89370400440532013000",
            currency: "CZK",
            vatMode: "standard",
            items: [{ description: "Služba", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100_000, vatRate: 21 }],
          }),
        ).rejects.toBeInstanceOf(DocumentDomainError);

        // 2. Kanonické rozlišení VS napříč řadami a úvodními nulami (020260001 vs 20260001)
        const inv1 = await createOrIssueDocument({
          company,
          action: "issue",
          docType: "invoice",
          number: "A-2026-0001",
          variableSymbol: "020260001",
          customer: { name: "Odběratel A", street: "A 1", city: "Praha", zip: "11000" },
          issueDate: "2026-06-10",
          duzp: "2026-06-10",
          dueDate: "2026-06-24",
          paymentMethod: "bank_transfer",
          currency: "CZK",
          vatMode: "standard",
          items: [{ description: "Služba A", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100_000, vatRate: 21 }],
        });
        const inv2 = await createOrIssueDocument({
          company,
          action: "issue",
          docType: "invoice",
          number: "B-2026-0001",
          variableSymbol: "",
          customer: { name: "Odběratel B", street: "B 1", city: "Praha", zip: "11000" },
          issueDate: "2026-06-10",
          duzp: "2026-06-10",
          dueDate: "2026-06-24",
          paymentMethod: "bank_transfer",
          currency: "CZK",
          vatMode: "standard",
          items: [{ description: "Služba B", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100_000, vatRate: 21 }],
        });
        const [inv1Row] = await db.select().from(invoices).where(eq(invoices.id, inv1.id));
        const [inv2Row] = await db.select().from(invoices).where(eq(invoices.id, inv2.id));
        expect(normalizeVs(inv1Row.variableSymbol)).not.toBe(normalizeVs(inv2Row.variableSymbol));

        // 3. Záloha s platbou před DUZP i po DUZP: vyúčtování odečte jen platbu <= DUZP a platbu > DUZP převede na konečnou fakturu
        const proforma = await createOrIssueDocument({
          company,
          action: "issue",
          docType: "proforma",
          customer: { name: "Klient Záloha", street: "C 1", city: "Praha", zip: "11000" },
          issueDate: "2026-06-01",
          duzp: "2026-06-01",
          dueDate: "2026-06-15",
          paymentMethod: "bank_transfer",
          currency: "CZK",
          vatMode: "standard",
          items: [{ description: "Projekt", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100_000, vatRate: 21 }],
        });
        let firstPaymentId = "";
        await db.transaction(async (tx) => {
          const lockedPf = await lockInvoice(tx, companyId, proforma.id);
          const rec = await recordInvoicePayment(tx, {
            companyId,
            invoice: lockedPf!,
            allocMinor: 50_000,
            currency: "CZK",
            paidAt: "2026-06-05",
            method: "bank_transfer",
            variableSymbol: "920260001",
            note: "Platba před DUZP",
          });
          firstPaymentId = rec.paymentId;
        });
        await db.transaction(async (tx) => {
          const lockedPf = await lockInvoice(tx, companyId, proforma.id);
          await recordInvoicePayment(tx, {
            companyId,
            invoice: lockedPf!,
            allocMinor: 30_000,
            currency: "CZK",
            paidAt: "2026-06-20",
            method: "bank_transfer",
            variableSymbol: "920260001",
            note: "Platba po DUZP",
          });
        });

        // § 20a ZDPH: plátce DPH nesmí vyúčtovat zálohu s platbou před DUZP bez daňového dokladu k přijaté platbě
        await expect(
          createOrIssueDocument({
            company,
            action: "issue",
            docType: "invoice",
            relatedDocumentId: proforma.id,
            customer: { name: "Klient Záloha", street: "C 1", city: "Praha", zip: "11000" },
            issueDate: "2026-06-10",
            duzp: "2026-06-10",
            dueDate: "2026-06-24",
            paymentMethod: "bank_transfer",
            bankAccountNumber: "19-2000145399/0800",
            currency: "CZK",
            vatMode: "standard",
            items: [{ description: "Projekt", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100_000, vatRate: 21 }],
          }),
        ).rejects.toBeInstanceOf(DocumentDomainError);

        // Vystavíme daňový doklad k přijaté platbě z 5.6.
        await issueAdvanceTaxDocument({
          company,
          proformaId: proforma.id,
          paymentId: firstPaymentId,
        });

        const settlement = await createOrIssueDocument({
          company,
          action: "issue",
          docType: "invoice",
          relatedDocumentId: proforma.id,
          customer: { name: "Klient Záloha", street: "C 1", city: "Praha", zip: "11000" },
          issueDate: "2026-06-10",
          duzp: "2026-06-10",
          dueDate: "2026-06-24",
          paymentMethod: "bank_transfer",
          bankAccountNumber: "19-2000145399/0800",
          currency: "CZK",
          vatMode: "standard",
          items: [{ description: "Projekt", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100_000, vatRate: 21 }],
        });
        const [settleRow] = await db.select().from(invoices).where(eq(invoices.id, settlement.id));
        const [pfAfter] = await db.select().from(invoices).where(eq(invoices.id, proforma.id));
        // Odpočet zálohy je jen 500 Kč (platba z 5.6. se zdaněným DD), zbývá na faktuře 710 Kč,
        // platba 300 Kč z 20.6. se převedla na úhradu konečné faktury a QR kód chce jen zbývajících 410 Kč!
        expect(settleRow.proformaDeductionMinor).toBe(50_000);
        expect(settleRow.totalMinor).toBe(71_000);
        expect(settleRow.paidMinor).toBe(30_000);
        expect(settleRow.spaydString).toContain("*AM:410.00*");
        expect(pfAfter.paidMinor).toBe(50_000);
        expect(pfAfter.quoteStatus).toBe("converted");

        // 4. I kdyby starší/importovaná záloha měla quoteStatus="open", recordInvoicePayment ji odmítne (409)
        await db
          .update(invoices)
          .set({ quoteStatus: "open" })
          .where(eq(invoices.id, proforma.id));
        await expect(
          db.transaction(async (tx) => {
            const lockedPf = await lockInvoice(tx, companyId, proforma.id);
            await recordInvoicePayment(tx, {
              companyId,
              invoice: lockedPf!,
              allocMinor: 10_000,
              currency: "CZK",
              paidAt: "2026-06-25",
              method: "bank_transfer",
              variableSymbol: "920260001",
              note: "Zakázaná platba na vyúčtovanou zálohu",
            });
          }),
        ).rejects.toBeInstanceOf(SettlementError);

        // 5. Koncept vyúčtování nelze vystavit poté, co byla zdrojová záloha stornována
        const pfToCancel = await createOrIssueDocument({
          company,
          action: "issue",
          docType: "proforma",
          customer: { name: "Klient Storno", street: "D 1", city: "Praha", zip: "11000" },
          issueDate: "2026-06-01",
          duzp: "2026-06-01",
          dueDate: "2026-06-15",
          paymentMethod: "bank_transfer",
          currency: "CZK",
          vatMode: "standard",
          items: [{ description: "Záloha", quantityMilli: 1000, unit: "ks", unitPriceMinor: 50_000, vatRate: 21 }],
        });
        const draftSettlement = await convertToInvoiceDraft({ company, sourceId: pfToCancel.id });
        // Koncept vyúčtování NESMÍ blokovat přijetí platby na dosud otevřenou zálohu (testujeme před stornem na jiné záloze)
        const pfWithDraft = await createOrIssueDocument({
          company,
          action: "issue",
          docType: "proforma",
          customer: { name: "Klient Koncept", street: "E 1", city: "Praha", zip: "11000" },
          issueDate: "2026-06-01",
          duzp: "2026-06-01",
          dueDate: "2026-06-15",
          paymentMethod: "bank_transfer",
          currency: "CZK",
          vatMode: "standard",
          items: [{ description: "Záloha", quantityMilli: 1000, unit: "ks", unitPriceMinor: 50_000, vatRate: 21 }],
        });
        await convertToInvoiceDraft({ company, sourceId: pfWithDraft.id });
        await db.transaction(async (tx) => {
          const lockedOpenPf = await lockInvoice(tx, companyId, pfWithDraft.id);
          await recordInvoicePayment(tx, {
            companyId,
            invoice: lockedOpenPf!,
            allocMinor: 20_000,
            currency: "CZK",
            paidAt: "2026-06-04",
            method: "bank_transfer",
            variableSymbol: "920260003",
            note: "Platba při existenci konceptu vyúčtování",
          });
        });

        await cancelIssuedDocument({
          companyId,
          invoiceId: pfToCancel.id,
          reason: "Zákazník zrušil objednávku",
        });
        const [draftRow] = await db.select().from(invoices).where(eq(invoices.id, draftSettlement.id));
        await expect(
          updateOrIssueDraft({
            company,
            existing: draftRow,
            action: "issue",
          }),
        ).rejects.toBeInstanceOf(DocumentDomainError);

        // 6. POSIX REGEXP_REPLACE z /api/tax-verify funguje v PostgreSQL na přesném i formátovaném DIČ
        const contactId = crypto.randomUUID();
        await db.insert(contacts).values({
          id: contactId,
          companyId,
          name: "Alza test",
          ico: "27082440",
          dic: "CZ 270-824.40",
          vatPayer: true,
          createdAt: now,
          updatedAt: now,
        });
        const updatedContacts = await db
          .update(contacts)
          .set({ adisVerifiedAt: now, updatedAt: now })
          .where(
            and(
              eq(contacts.id, contactId),
              eq(contacts.companyId, companyId),
              sql`UPPER(REGEXP_REPLACE(${contacts.dic}, '[[:space:]./-]+', '', 'g')) = ${"CZ27082440"}`,
            ),
          )
          .returning({ id: contacts.id });
        expect(updatedContacts).toHaveLength(1);

        // 7. Pokladní doklad s invoiceId BEZ hotovostní alokace v `payments` se započte do limitu 270 000 Kč
        const regId = crypto.randomUUID();
        await db.insert(cashRegisters).values({
          id: regId,
          companyId,
          name: "Hlavní pokladna CZK",
          currency: "CZK",
          initialBalanceMinor: 0,
          isDefault: true,
          createdAt: now,
        });
        await db.insert(cashVouchers).values({
          id: crypto.randomUUID(),
          companyId,
          cashRegisterId: regId,
          direction: "in",
          number: "PPD-2026-0001",
          amountMinor: 20_000_000, // 200 000 Kč
          currency: "CZK",
          counterpartyName: "Hotovostní Klient s.r.o.",
          description: "Úhrada faktury hotově",
          issuedAt: "2026-06-12",
          invoiceId: inv1.id,
          isInternalTransfer: false,
          createdAt: now,
        });
        const cashLimitResult = await db.transaction((tx) =>
          checkDailyCashLimit(tx, {
            companyId,
            date: "2026-06-12",
            amountMinor: 10_000_000, // + 100 000 Kč => 300 000 Kč > 270 000 Kč
            currency: "CZK",
            direction: "in",
            counterpartyName: "Hotovostní Klient, s. r. o.",
          }),
        );
        expect(cashLimitResult.ok).toBe(false);

        // 8. Historická záloha s paidMinor > 0 a paidAt > DUZP bez řádků v payment_allocations nesmí platbu tiše zahodit (409)
        const histPf = await createOrIssueDocument({
          company,
          action: "issue",
          docType: "proforma",
          customer: { name: "Historický Klient", street: "H 1", city: "Praha", zip: "11000" },
          issueDate: "2026-06-01",
          duzp: "2026-06-01",
          dueDate: "2026-06-15",
          paymentMethod: "bank_transfer",
          currency: "CZK",
          vatMode: "standard",
          items: [{ description: "Záloha", quantityMilli: 1000, unit: "ks", unitPriceMinor: 50_000, vatRate: 21 }],
        });
        await db
          .update(invoices)
          .set({ paidMinor: 50_000, paidAt: "2026-06-25" })
          .where(eq(invoices.id, histPf.id));
        await expect(
          createOrIssueDocument({
            company,
            action: "issue",
            docType: "invoice",
            relatedDocumentId: histPf.id,
            customer: { name: "Historický Klient", street: "H 1", city: "Praha", zip: "11000" },
            issueDate: "2026-06-10",
            duzp: "2026-06-10",
            dueDate: "2026-06-24",
            paymentMethod: "bank_transfer",
            currency: "CZK",
            vatMode: "standard",
            items: [{ description: "Dodávka", quantityMilli: 1000, unit: "ks", unitPriceMinor: 50_000, vatRate: 21 }],
          }),
        ).rejects.toBeInstanceOf(DocumentDomainError);

        // 9. Přeplatek po DUZP přesunutý na konečnou fakturu nezůstane uvězněný na vyúčtované záloze a lze jej zrušit
        const overpayPf = await createOrIssueDocument({
          company,
          action: "issue",
          docType: "proforma",
          customer: { name: "Klient Přeplatek", street: "P 1", city: "Praha", zip: "11000" },
          issueDate: "2026-06-01",
          duzp: "2026-06-01",
          dueDate: "2026-06-15",
          paymentMethod: "bank_transfer",
          currency: "CZK",
          vatMode: "standard",
          items: [{ description: "Záloha", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100_000, vatRate: 21 }],
        });
        let overpayPaymentId = "";
        await db.transaction(async (tx) => {
          const lockedPf = await lockInvoice(tx, companyId, overpayPf.id);
          const rec = await recordInvoicePayment(tx, {
            companyId,
            invoice: lockedPf!,
            allocMinor: 121_000,
            currency: "CZK",
            paidAt: "2026-06-20",
            method: "bank_transfer",
            variableSymbol: "920260009",
            note: "Platba po DUZP převyšující finální fakturu",
          });
          overpayPaymentId = rec.paymentId;
        });
        const smallerFinal = await createOrIssueDocument({
          company,
          action: "issue",
          docType: "invoice",
          relatedDocumentId: overpayPf.id,
          customer: { name: "Klient Přeplatek", street: "P 1", city: "Praha", zip: "11000" },
          issueDate: "2026-06-10",
          duzp: "2026-06-10",
          dueDate: "2026-06-24",
          paymentMethod: "bank_transfer",
          bankAccountNumber: "19-2000145399/0800",
          currency: "CZK",
          vatMode: "standard",
          items: [{ description: "Dodávka", quantityMilli: 1000, unit: "ks", unitPriceMinor: 50_000, vatRate: 21 }],
        });
        const [smallerRow] = await db.select().from(invoices).where(eq(invoices.id, smallerFinal.id));
        expect(smallerRow.totalMinor).toBe(60_500);
        expect(smallerRow.paidMinor).toBe(60_500);
        expect(smallerRow.spaydString).toBe("");
        // Zrušení této přesunuté platby musí projít (nezůstala alokace na vyúčtované záloze)
        await db.transaction((tx) => reverseInvoicePayment(tx, companyId, overpayPaymentId));
        const [smallerAfterRev] = await db.select().from(invoices).where(eq(invoices.id, smallerFinal.id));
        expect(smallerAfterRev.paidMinor).toBe(0);

        // 10. Více po-DUZP hotovostních plateb převyšujících doplatek: všechny opustí zálohu,
        // druhá lze zrušit A před zrušením se do limitu 270 000 Kč počítají PLNÉ částky plateb (ne omezené alokace).
        const multiCashPf = await createOrIssueDocument({
          company,
          action: "issue",
          docType: "proforma",
          customer: { name: "Klient MultiCash", street: "MC 1", city: "Praha", zip: "11000" },
          issueDate: "2026-06-01",
          duzp: "2026-06-01",
          dueDate: "2026-06-15",
          paymentMethod: "cash",
          currency: "CZK",
          vatMode: "standard",
          items: [{ description: "Záloha", quantityMilli: 1000, unit: "ks", unitPriceMinor: 20_000_000, vatRate: 0 }],
        });
        let cashPay1Id = "";
        let cashPay2Id = "";
        await db.transaction(async (tx) => {
          const lockedPf1 = await lockInvoice(tx, companyId, multiCashPf.id);
          const p1 = await recordInvoicePayment(tx, {
            companyId,
            invoice: lockedPf1!,
            allocMinor: 10_000_000, // 100 000 Kč
            currency: "CZK",
            paidAt: "2026-06-22",
            method: "cash",
            variableSymbol: "920260010",
            note: "1. hotovostní platba po DUZP",
          });
          cashPay1Id = p1.paymentId;
          const lockedPf2 = await lockInvoice(tx, companyId, multiCashPf.id);
          const p2 = await recordInvoicePayment(tx, {
            companyId,
            invoice: lockedPf2!,
            allocMinor: 10_000_000, // 100 000 Kč
            currency: "CZK",
            paidAt: "2026-06-22",
            method: "cash",
            variableSymbol: "920260010",
            note: "2. hotovostní platba po DUZP",
          });
          cashPay2Id = p2.paymentId;
        });
        const smallMultiFinal = await createOrIssueDocument({
          company,
          action: "issue",
          docType: "invoice",
          relatedDocumentId: multiCashPf.id,
          customer: { name: "Klient MultiCash", street: "MC 1", city: "Praha", zip: "11000" },
          issueDate: "2026-06-10",
          duzp: "2026-06-10",
          dueDate: "2026-06-24",
          paymentMethod: "cash",
          currency: "CZK",
          vatMode: "standard",
          items: [{ description: "Menší dodávka", quantityMilli: 1000, unit: "ks", unitPriceMinor: 5_000_000, vatRate: 21 }],
        });
        const [pfAfterMulti] = await db.select().from(invoices).where(eq(invoices.id, multiCashPf.id));
        const [finalAfterMulti] = await db.select().from(invoices).where(eq(invoices.id, smallMultiFinal.id));
        expect(pfAfterMulti.paidMinor).toBe(0);
        expect(pfAfterMulti.quoteStatus).toBe("converted");
        expect(finalAfterMulti.totalMinor).toBe(6_050_000);
        expect(finalAfterMulti.paidMinor).toBe(6_050_000);
        // 100k + 100k = 200k hotově ten den -> dalších 100k musí narazit na zákonný limit 270 000 Kč
        const multiCashLimit = await db.transaction((tx) =>
          checkDailyCashLimit(tx, {
            companyId,
            date: "2026-06-22",
            amountMinor: 10_000_000,
            currency: "CZK",
            direction: "in",
            counterpartyName: "Klient MultiCash",
          }),
        );
        expect(multiCashLimit.ok).toBe(false);
        // Druhá (neuplatněná, amountMinor = 0) i první platba musí jít zrušit bez blokace vyúčtovanou zálohou
        await db.transaction((tx) => reverseInvoicePayment(tx, companyId, cashPay2Id));
        const [finalAfterRev2] = await db.select().from(invoices).where(eq(invoices.id, smallMultiFinal.id));
        expect(finalAfterRev2.paidMinor).toBe(6_050_000);
        await db.transaction((tx) => reverseInvoicePayment(tx, companyId, cashPay1Id));
        const [finalAfterRev1] = await db.select().from(invoices).where(eq(invoices.id, smallMultiFinal.id));
        expect(finalAfterRev1.paidMinor).toBe(0);

        // 11. Vyúčtovací faktura s odlišným odběratelem než zdrojová záloha je zamítnuta (409);
        // u téhož odběratele si přesunutá hotovostní platba zachová originInvoiceId i counterpartySnapshotJson
        // a pokladní doklad navázaný na původní zálohu se nezapočte dvakrát.
        const payerAPf = await createOrIssueDocument({
          company,
          action: "issue",
          docType: "proforma",
          customer: { name: "Původní Plátce A", street: "A 1", city: "Praha", zip: "11000" },
          issueDate: "2026-06-01",
          duzp: "2026-06-01",
          dueDate: "2026-06-15",
          paymentMethod: "cash",
          currency: "CZK",
          vatMode: "standard",
          items: [{ description: "Záloha A", quantityMilli: 1000, unit: "ks", unitPriceMinor: 20_000_000, vatRate: 0 }],
        });
        await db.transaction(async (tx) => {
          const lockedA = await lockInvoice(tx, companyId, payerAPf.id);
          await recordInvoicePayment(tx, {
            companyId,
            invoice: lockedA!,
            allocMinor: 20_000_000, // 200 000 Kč
            currency: "CZK",
            paidAt: "2026-06-25",
            method: "cash",
            variableSymbol: "920260011",
            note: "Hotovost od Plátce A po DUZP",
          });
        });
        // Pokladní doklad navázaný na původní zálohu (200 000 Kč ten samý den) nesmí způsobit dvojí zápočet
        const regId11 = crypto.randomUUID();
        await db.insert(cashRegisters).values({
          id: regId11,
          companyId,
          name: "Pokladna 11",
          currency: "CZK",
          initialBalanceMinor: 0,
          createdAt: now,
        });
        await db.insert(cashVouchers).values({
          id: crypto.randomUUID(),
          companyId,
          cashRegisterId: regId11,
          number: "PPD-2026-0011",
          direction: "in",
          status: "active",
          amountMinor: 20_000_000,
          currency: "CZK",
          issuedAt: "2026-06-25",
          counterpartyName: "Původní Plátce A",
          description: "Hotovostní příjem na zálohu",
          invoiceId: payerAPf.id,
          createdAt: now,
        });
        // Změna odběratele (jiné jméno, ale i stejné jméno s jiným městem bez IČO/DIČ) musí selhat (409)
        await expect(
          createOrIssueDocument({
            company,
            action: "issue",
            docType: "invoice",
            relatedDocumentId: payerAPf.id,
            customer: { name: "Jiný Odběratel B", street: "B 1", city: "Brno", zip: "60200" },
            issueDate: "2026-06-10",
            duzp: "2026-06-10",
            dueDate: "2026-06-24",
            paymentMethod: "cash",
            currency: "CZK",
            vatMode: "standard",
            items: [{ description: "Dodávka B", quantityMilli: 1000, unit: "ks", unitPriceMinor: 8_000_000, vatRate: 21 }],
          }),
        ).rejects.toThrow(/Odběratel na vyúčtovací faktuře se neshoduje/);
        await expect(
          createOrIssueDocument({
            company,
            action: "issue",
            docType: "invoice",
            relatedDocumentId: payerAPf.id,
            customer: { name: "Původní Plátce A", street: "Jiná 99", city: "Brno", zip: "60200" },
            issueDate: "2026-06-10",
            duzp: "2026-06-10",
            dueDate: "2026-06-24",
            paymentMethod: "cash",
            currency: "CZK",
            vatMode: "standard",
            items: [{ description: "Dodávka A2", quantityMilli: 1000, unit: "ks", unitPriceMinor: 8_000_000, vatRate: 21 }],
          }),
        ).rejects.toThrow(/Odběratel na vyúčtovací faktuře se neshoduje/);
        // Vyúčtování na téhož odběratele projde a přesunutá platba deduplikuje pokladní doklad ze zálohy:
        await createOrIssueDocument({
          company,
          action: "issue",
          docType: "invoice",
          relatedDocumentId: payerAPf.id,
          customer: { name: "Původní Plátce A", street: "A 1", city: "Praha", zip: "11000" },
          issueDate: "2026-06-10",
          duzp: "2026-06-10",
          dueDate: "2026-06-24",
          paymentMethod: "cash",
          currency: "CZK",
          vatMode: "standard",
          items: [{ description: "Dodávka A", quantityMilli: 1000, unit: "ks", unitPriceMinor: 8_000_000, vatRate: 21 }],
        });
        // 200k (deduplikováno s PPD na záloze) + 60k = 260k <= 270k -> projde; + 100k = 300k > 270k -> zamítnuto!
        const limitOkForA = await db.transaction((tx) =>
          checkDailyCashLimit(tx, {
            companyId,
            date: "2026-06-25",
            amountMinor: 6_000_000,
            currency: "CZK",
            direction: "in",
            counterpartyName: "Původní Plátce A",
          }),
        );
        expect(limitOkForA.ok).toBe(true);
        const limitExceedForA = await db.transaction((tx) =>
          checkDailyCashLimit(tx, {
            companyId,
            date: "2026-06-25",
            amountMinor: 10_000_000,
            currency: "CZK",
            direction: "in",
            counterpartyName: "Původní Plátce A",
          }),
        );
        expect(limitExceedForA.ok).toBe(false);

        // 12. Nepárovaný chybný/duplicitní daňový doklad nesmí snížit DPH konečné faktury (409)
        // a issueAdvanceTaxDocument odmítne duplicitní DD pro platbu již krytou historickým nenavázaným DD (409)
        const vatPf = await createOrIssueDocument({
          company,
          action: "issue",
          docType: "proforma",
          customer: { name: "DPH Klient", street: "D 1", city: "Praha", zip: "11000" },
          issueDate: "2026-06-01",
          duzp: "2026-06-01",
          dueDate: "2026-06-15",
          paymentMethod: "bank_transfer",
          currency: "CZK",
          vatMode: "standard",
          items: [{ description: "Záloha DPH", quantityMilli: 1000, unit: "ks", unitPriceMinor: 200_000, vatRate: 21 }],
        });
        let vatPay1Id = "";
        let vatPay2Id = "";
        await db.transaction(async (tx) => {
          const lp1 = await lockInvoice(tx, companyId, vatPf.id);
          vatPay1Id = (
            await recordInvoicePayment(tx, {
              companyId,
              invoice: lp1!,
              allocMinor: 121_000,
              currency: "CZK",
              paidAt: "2026-06-05",
              method: "bank_transfer",
              variableSymbol: "920260012",
              note: "Platba 1 před DUZP",
            })
          ).paymentId;
          const lp2 = await lockInvoice(tx, companyId, vatPf.id);
          vatPay2Id = (
            await recordInvoicePayment(tx, {
              companyId,
              invoice: lp2!,
              allocMinor: 121_000,
              currency: "CZK",
              paidAt: "2026-06-15",
              method: "bank_transfer",
              variableSymbol: "920260012",
              note: "Platba 2 v den DUZP",
            })
          ).paymentId;
        });
        await issueAdvanceTaxDocument({ company, proformaId: vatPf.id, paymentId: vatPay1Id });
        // Vložíme cizí nenavázaný DD s jiným dnem (2026-06-02) -> nesmí projít do vyúčtování (409)
        const wrongDayTdId = crypto.randomUUID();
        await db.insert(invoices).values({
          id: wrongDayTdId,
          companyId,
          docType: "tax_document",
          number: "DD-WRONG-DAY",
          status: "issued",
          relatedDocumentId: vatPf.id,
          sourcePaymentId: null,
          issueDate: "2026-06-02",
          duzp: "2026-06-02",
          dueDate: "2026-06-02",
          paymentMethod: "bank_transfer",
          currency: "CZK",
          vatMode: "standard",
          vatRegime: "domestic",
          supplierSnapshotJson: JSON.stringify({ name: company.name, vatPayer: true, vatStatus: "vat_payer" }),
          customerSnapshotJson: JSON.stringify({ name: "DPH Klient" }),
          bankSnapshotJson: "{}",
          subtotalMinor: 100_000,
          vatTotalMinor: 21_000,
          totalMinor: 121_000,
          paidMinor: 121_000,
          createdAt: now,
          updatedAt: now,
        });
        await db.insert(invoiceItems).values({
          id: crypto.randomUUID(),
          invoiceId: wrongDayTdId,
          position: 0,
          description: "Chybný DD",
          quantityMilli: 1000,
          unit: "ks",
          unitPriceMinor: 100_000,
          priceType: "without_vat",
          vatRate: 21,
          taxCategory: "standard",
          subtotalMinor: 100_000,
          vatMinor: 21_000,
          totalMinor: 121_000,
        });
        await expect(
          createOrIssueDocument({
            company,
            action: "issue",
            docType: "invoice",
            relatedDocumentId: vatPf.id,
            customer: { name: "DPH Klient", street: "D 1", city: "Praha", zip: "11000" },
            issueDate: "2026-06-15",
            duzp: "2026-06-15",
            dueDate: "2026-06-29",
            paymentMethod: "bank_transfer",
            currency: "CZK",
            vatMode: "standard",
            items: [{ description: "Dodávka", quantityMilli: 1000, unit: "ks", unitPriceMinor: 200_000, vatRate: 21 }],
          }),
        ).rejects.toBeInstanceOf(DocumentDomainError);
        // Přesuneme DUZP nenavázaného DD na den 2. platby (2026-06-15) -> issueAdvanceTaxDocument pro 2. platbu musí odmítnout (409)
        await db.update(invoices).set({ duzp: "2026-06-15" }).where(eq(invoices.id, wrongDayTdId));
        await expect(
          issueAdvanceTaxDocument({ company, proformaId: vatPf.id, paymentId: vatPay2Id }),
        ).rejects.toThrow(/již byl daňový doklad/);

        // Částečné historické pokrytí: platba 100 000 hal + nenavázaný DD na 40 000 hal téhož dne
        // -> issueAdvanceTaxDocument vystaví DD JEN na zbývajících 60 000 hal (ne plných 100 000 hal)
        const partialLegacyPf = await createOrIssueDocument({
          company,
          action: "issue",
          docType: "proforma",
          customer: { name: "DPH Částečný", street: "C 1", city: "Praha", zip: "11000" },
          issueDate: "2026-06-01",
          duzp: "2026-06-01",
          dueDate: "2026-06-15",
          paymentMethod: "bank_transfer",
          currency: "CZK",
          vatMode: "standard",
          items: [{ description: "Záloha", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100_000, vatRate: 21 }],
        });
        let partialPayId = "";
        await db.transaction(async (tx) => {
          const lp = await lockInvoice(tx, companyId, partialLegacyPf.id);
          partialPayId = (
            await recordInvoicePayment(tx, {
              companyId,
              invoice: lp!,
              allocMinor: 100_000,
              currency: "CZK",
              paidAt: "2026-06-06",
              method: "bank_transfer",
              variableSymbol: "920260013",
              note: "Platba 1000 Kč",
            })
          ).paymentId;
        });
        const legacy40Id = crypto.randomUUID();
        await db.insert(invoices).values({
          id: legacy40Id,
          companyId,
          docType: "tax_document",
          number: "DD-LEG-40",
          status: "issued",
          relatedDocumentId: partialLegacyPf.id,
          sourcePaymentId: null,
          issueDate: "2026-06-06",
          duzp: "2026-06-06",
          dueDate: "2026-06-06",
          paymentMethod: "bank_transfer",
          currency: "CZK",
          vatMode: "standard",
          vatRegime: "domestic",
          supplierSnapshotJson: JSON.stringify({ name: company.name, vatPayer: true, vatStatus: "vat_payer" }),
          customerSnapshotJson: JSON.stringify({ name: "DPH Částečný" }),
          bankSnapshotJson: "{}",
          subtotalMinor: 33_058,
          vatTotalMinor: 6_942,
          totalMinor: 40_000,
          paidMinor: 40_000,
          createdAt: now,
          updatedAt: now,
        });
        const remainderTd = await issueAdvanceTaxDocument({
          company,
          proformaId: partialLegacyPf.id,
          paymentId: partialPayId,
        });
        const [remTdRow] = await db.select().from(invoices).where(eq(invoices.id, remainderTd.id));
        expect(remTdRow.totalMinor).toBe(60_000);

        // 13. Vystavení importovaného konceptu daňového dokladu přes updateOrIssueDraft musí být odmítnuto (409)
        const draftTdId = crypto.randomUUID();
        await db.insert(invoices).values({
          id: draftTdId,
          companyId,
          docType: "tax_document",
          number: "KONCEPT-DD-IMP",
          status: "draft",
          relatedDocumentId: vatPf.id,
          issueDate: "2026-06-15",
          duzp: "2026-06-15",
          dueDate: "2026-06-15",
          paymentMethod: "bank_transfer",
          currency: "CZK",
          vatMode: "standard",
          vatRegime: "domestic",
          supplierSnapshotJson: JSON.stringify({ name: company.name, vatPayer: true, vatStatus: "vat_payer" }),
          customerSnapshotJson: JSON.stringify({ name: "DPH Klient" }),
          bankSnapshotJson: "{}",
          subtotalMinor: 100_000,
          vatTotalMinor: 21_000,
          totalMinor: 121_000,
          createdAt: now,
          updatedAt: now,
        });
        await db.insert(invoiceItems).values({
          id: crypto.randomUUID(),
          invoiceId: draftTdId,
          position: 0,
          description: "Koncept DD",
          quantityMilli: 1000,
          unit: "ks",
          unitPriceMinor: 100_000,
          priceType: "without_vat",
          vatRate: 21,
          taxCategory: "standard",
          subtotalMinor: 100_000,
          vatMinor: 21_000,
          totalMinor: 121_000,
        });
        const [draftTdRow] = await db.select().from(invoices).where(eq(invoices.id, draftTdId));
        await expect(
          updateOrIssueDraft({
            company,
            existing: draftTdRow,
            action: "issue",
            customer: { name: "DPH Klient", street: "D 1", city: "Praha", zip: "11000" },
            issueDate: "2026-06-15",
            duzp: "2026-06-15",
            dueDate: "2026-06-15",
            paymentMethod: "bank_transfer",
            currency: "CZK",
            vatMode: "standard",
            items: [{ description: "Koncept DD", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100_000, vatRate: 21 }],
          }),
        ).rejects.toBeInstanceOf(DocumentDomainError);

        // 14. Historický hotovostní nákup se zhmotní k původnímu datu (Den 1) a neposune se na Den 2
        const legacyPurId = crypto.randomUUID();
        await db.insert(purchases).values({
          id: legacyPurId,
          companyId,
          docType: "received_invoice",
          number: "PF-LEG-01",
          supplierSnapshotJson: JSON.stringify({ name: "Dodavatel Hotovost" }),
          receivedDate: "2026-05-01",
          issueDate: "2026-05-01",
          duzp: "2026-05-01",
          dueDate: "2026-05-15",
          paymentMethod: "cash",
          currency: "CZK",
          vatMode: "standard",
          subtotalMinor: 30_000_000,
          vatTotalMinor: 0,
          totalMinor: 30_000_000,
          paidMinor: 20_000_000, // 200 000 Kč historicky dne 2026-05-01 bez řádku v payments
          paidAt: "2026-05-01",
          createdAt: now,
          updatedAt: now,
        });
        await db.transaction(async (tx) => {
          const [purRow] = await tx
            .select()
            .from(purchases)
            .where(and(eq(purchases.id, legacyPurId), eq(purchases.companyId, companyId)))
            .for("update");
          await materializeLegacyPurchasePaymentIfNeeded(tx, companyId, purRow, now);
          await tx.insert(payments).values({
            id: crypto.randomUUID(),
            companyId,
            direction: "out",
            amountMinor: 5_000_000, // 50 000 Kč dne 2026-05-02
            currency: "CZK",
            paidAt: "2026-05-02",
            method: "cash",
            purchaseId: legacyPurId,
            note: "Doplatek Den 2",
            createdAt: now,
          });
          await tx
            .update(purchases)
            .set({ paidMinor: 25_000_000, paidAt: "2026-05-02", updatedAt: now })
            .where(eq(purchases.id, legacyPurId));
        });
        // Den 1 stále drží 200k -> +100k musí narazit na limit 270k; Den 2 má jen 50k -> +200k projde!
        const day1CashCheck = await db.transaction((tx) =>
          checkDailyCashLimit(tx, {
            companyId,
            date: "2026-05-01",
            amountMinor: 10_000_000,
            currency: "CZK",
            direction: "out",
            counterpartyName: "Dodavatel Hotovost",
          }),
        );
        expect(day1CashCheck.ok).toBe(false);
        const day2CashCheck = await db.transaction((tx) =>
          checkDailyCashLimit(tx, {
            companyId,
            date: "2026-05-02",
            amountMinor: 20_000_000,
            currency: "CZK",
            direction: "out",
            counterpartyName: "Dodavatel Hotovost",
          }),
        );
        expect(day2CashCheck).toEqual({ ok: true, totalTodayCzkMinor: 25_000_000 });

        // 15. Import runner: více vyúčtovaných záloh (settledProformaExternalIds), srovnání stale paidMinor=0
        // a importovaná bankovní vazba bez paymentId
        const importUserId = `test-imp-${crypto.randomUUID()}`;
        await db.insert(companyMemberships).values({
          id: crypto.randomUUID(),
          companyId,
          userId: importUserId,
          role: "owner",
          createdAt: now,
        });
        const impBundle = manymiImportBundleSchema.parse({
          source: "idoklad_api_v3",
          exportedAt: now,
          company: { name: company.name },
          invoices: [
            {
              externalId: "pf-imp-1",
              docType: "proforma",
              number: "ZF-IMP-001",
              status: "issued",
              quoteStatus: "open",
              issueDate: "2026-04-01",
              duzp: "2026-04-01",
              dueDate: "2026-04-15",
              customer: { name: "Import Zákazník" },
              subtotalMinor: 100_000,
              vatTotalMinor: 0,
              totalMinor: 100_000,
              paidMinor: 0, // stale 0 header!
              items: [{ description: "Záloha 1", unitPriceMinor: 100_000, vatRate: 0, subtotalMinor: 100_000, vatMinor: 0, totalMinor: 100_000 }],
            },
            {
              externalId: "pf-imp-2",
              docType: "proforma",
              number: "ZF-IMP-002",
              status: "issued",
              quoteStatus: "open",
              issueDate: "2026-04-02",
              duzp: "2026-04-02",
              dueDate: "2026-04-16",
              customer: { name: "Import Zákazník" },
              subtotalMinor: 100_000,
              vatTotalMinor: 0,
              totalMinor: 100_000,
              paidMinor: 100_000,
              paidAt: "2026-04-03",
              items: [{ description: "Záloha 2", unitPriceMinor: 100_000, vatRate: 0, subtotalMinor: 100_000, vatMinor: 0, totalMinor: 100_000 }],
            },
            {
              externalId: "inv-imp-final",
              docType: "invoice",
              number: "VF-IMP-001",
              status: "issued",
              issueDate: "2026-04-20",
              duzp: "2026-04-20",
              dueDate: "2026-05-04",
              relatedExternalId: "pf-imp-1",
              settledProformaExternalIds: ["pf-imp-1", "pf-imp-2"],
              proformaDeductionMinor: 100_000,
              customer: { name: "Import Zákazník" },
              subtotalMinor: 200_000,
              vatTotalMinor: 0,
              totalMinor: 100_000,
              items: [{ description: "Finální dodávka", unitPriceMinor: 200_000, vatRate: 0, subtotalMinor: 200_000, vatMinor: 0, totalMinor: 200_000 }],
            },
          ],
          payments: [
            {
              externalId: "pay-imp-1",
              direction: "in",
              amountMinor: 100_000,
              currency: "CZK",
              paidAt: "2026-04-05T12:34:56.000Z",
              method: "bank_transfer",
              invoiceExternalId: "pf-imp-1",
            },
            {
              externalId: "pay-imp-refund",
              direction: "out",
              amountMinor: 20_000,
              currency: "CZK",
              paidAt: "2026-04-06T00:00:00.000Z",
              method: "bank_transfer",
              invoiceExternalId: "pf-imp-1",
            },
          ],
          bankTransactions: [
            {
              externalId: "btx-imp-1",
              direction: "credit",
              amountMinor: 200_000,
              currency: "CZK",
              bookedAt: "2026-04-25",
              matchedInvoiceExternalId: "inv-imp-final",
            },
          ],
        });
        await executeImportBundle({
          bundle: impBundle,
          userId: importUserId,
          userEmail: "imp@test.cz",
          options: { targetMode: "existing_company", existingCompanyId: companyId },
        });
        const impPfRows = await db
          .select()
          .from(invoices)
          .where(and(eq(invoices.companyId, companyId), eq(invoices.docType, "proforma")));
        const pfImp1 = impPfRows.find((r) => r.number === "ZF-IMP-001")!;
        const pfImp2 = impPfRows.find((r) => r.number === "ZF-IMP-002")!;
        expect(pfImp1.quoteStatus).toBe("converted");
        expect(pfImp2.quoteStatus).toBe("converted");
        // 100 000 příjem - 20 000 vratka = 80 000 čistě uhrazeno (odchozí vratka nesmí zvednout paidMinor na 120 000!)
        expect(pfImp1.paidMinor).toBe(80_000);
        // Nulové vazební řádky v invoice_advance_deductions nesmí vymazat uložený proformaDeductionMinor v PDF výpočtu!
        const [impFinalInv] = await db
          .select()
          .from(invoices)
          .where(and(eq(invoices.companyId, companyId), eq(invoices.number, "VF-IMP-001")));
        const impLinkRows = await db
          .select()
          .from(invoiceAdvanceDeductions)
          .where(eq(invoiceAdvanceDeductions.invoiceId, impFinalInv.id));
        expect(impLinkRows.length).toBe(2);
        const pdfComputed = calculateInvoiceTotals({
          vatMode: "non_vat",
          roundToWhole: false,
          discountPercent: 0,
          proformaDeductionMinor: impFinalInv.proformaDeductionMinor,
          advanceDeductions: impLinkRows,
          items: [{ quantityMilli: 1000, unitPriceMinor: 200_000, vatRate: 0 }],
        });
        expect(pdfComputed.proformaDeductionMinor).toBe(100_000);
        expect(pdfComputed.totalMinor).toBe(100_000);
        const [impPayRow] = await db
          .select()
          .from(payments)
          .where(
            and(
              eq(payments.companyId, companyId),
              eq(payments.originInvoiceId, pfImp1.id),
              eq(payments.direction, "in"), // na téže záloze visí i odchozí vratka
            ),
          )
          .orderBy(asc(payments.paidAt));
        expect(impPayRow).toBeTruthy();
        expect(impPayRow.paidAt).toBe("2026-04-05");
        expect(impPayRow.counterpartySnapshotJson).toContain("Import Zákazník");
        const [impBtx] = await db
          .select()
          .from(bankTransactions)
          .where(and(eq(bankTransactions.companyId, companyId), eq(bankTransactions.amountMinor, 200_000)));
        expect(impBtx?.paymentId).toBeNull();
        expect(impBtx?.matchedInvoiceId).toBeTruthy();
        // Odpárování importovaného bankovního pohybu s matchedInvoiceId a paymentId = null musí projít
        await unpairBankTransaction(companyId, impBtx.id, "test");
        const [impBtxAfter] = await db
          .select()
          .from(bankTransactions)
          .where(eq(bankTransactions.id, impBtx.id));
        expect(impBtxAfter.matchStatus).toBe("unmatched");
        expect(impBtxAfter.matchedInvoiceId).toBeNull();

        // 16. Otevřená zálohová faktura s vratkou (direction="out"):
        // - vyúčtování i vystavení DD musí být zamítnuto (409),
        // - zrušení vratky přes reverseInvoicePayment musí OBNOVIT paidMinor nahoru (80k -> 100k)!
        const refundOpenPf = await createOrIssueDocument({
          company,
          action: "issue",
          docType: "proforma",
          customer: { name: "Klient Vratka", street: "V 1", city: "Praha", zip: "11000" },
          issueDate: "2026-04-01",
          duzp: "2026-04-01",
          dueDate: "2026-04-15",
          paymentMethod: "bank_transfer",
          currency: "CZK",
          vatMode: "standard",
          items: [{ description: "Záloha Vratka", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100_000, vatRate: 0 }],
        });
        await db.transaction(async (tx) => {
          const lockedR = await lockInvoice(tx, companyId, refundOpenPf.id);
          await recordInvoicePayment(tx, {
            companyId,
            invoice: lockedR!,
            allocMinor: 100_000,
            currency: "CZK",
            paidAt: "2026-04-02",
            method: "bank_transfer",
            variableSymbol: "920260016",
            note: "Příjem 1000 Kč",
          });
        });
        const outRefundPayId = crypto.randomUUID();
        await db.insert(payments).values({
          id: outRefundPayId,
          companyId,
          direction: "out",
          amountMinor: 20_000,
          currency: "CZK",
          paidAt: "2026-04-03",
          method: "bank_transfer",
          originInvoiceId: refundOpenPf.id,
          counterpartySnapshotJson: JSON.stringify({ name: "Klient Vratka" }),
          note: "Vratka 200 Kč",
          createdAt: now,
        });
        await db.insert(paymentAllocations).values({
          id: crypto.randomUUID(),
          paymentId: outRefundPayId,
          invoiceId: refundOpenPf.id,
          amountMinor: 20_000,
          createdAt: now,
        });
        await db
          .update(invoices)
          .set({ paidMinor: 80_000 })
          .where(eq(invoices.id, refundOpenPf.id));
        // Vyúčtování i DD musí vrátit 409 dokud vratka není vyrovnána
        await expect(
          createOrIssueDocument({
            company,
            action: "issue",
            docType: "invoice",
            relatedDocumentId: refundOpenPf.id,
            customer: { name: "Klient Vratka", street: "V 1", city: "Praha", zip: "11000" },
            issueDate: "2026-04-10",
            duzp: "2026-04-10",
            dueDate: "2026-04-24",
            paymentMethod: "bank_transfer",
            currency: "CZK",
            vatMode: "standard",
            items: [{ description: "Dodávka", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100_000, vatRate: 21 }],
          }),
        ).rejects.toThrow(/vratku platby/);
        await expect(
          issueAdvanceTaxDocument({ company, proformaId: refundOpenPf.id }),
        ).rejects.toThrow(/vratku platby/);
        // Zrušení odchozí vratky obnoví paidMinor zpět na 100 000 (nikoli 60 000!)
        await db.transaction((tx) => reverseInvoicePayment(tx, companyId, outRefundPayId));
        const [refundPfAfterRev] = await db
          .select()
          .from(invoices)
          .where(eq(invoices.id, refundOpenPf.id));
        expect(refundPfAfterRev.paidMinor).toBe(100_000);
        expect(refundPfAfterRev.paidAt).toBe("2026-04-02");

        // Storno druhotné nulově uhrazené zálohy vyúčtované jen přes invoice_advance_deductions musí být odmítnuto (409)
        await db.update(invoices).set({ paidMinor: 0 }).where(eq(invoices.id, pfImp2.id));
        await expect(
          cancelIssuedDocument({
            companyId,
            invoiceId: pfImp2.id,
            reason: "Pokus o storno vyúčtované druhotné zálohy",
          }),
        ).rejects.toThrow(/již vyúčtována/);

        // 17. Round 10 regrese:
        // 17a. Přesný per-day solver nenavázaných historických DD (GPT i Claude případy + neřešitelný)
        const gptSolve = reconcileProformaTaxDocsToSlots(
          [
            { paymentId: "s1", paidAt: "2026-04-01", amountMinor: 100 },
            { paymentId: "s2", paidAt: "2026-04-01", amountMinor: 70 },
          ],
          [
            { sourcePaymentId: null, duzp: "2026-04-01", totalMinor: 50 },
            { sourcePaymentId: null, duzp: "2026-04-01", totalMinor: 80 },
            { sourcePaymentId: null, duzp: "2026-04-01", totalMinor: 20 },
            { sourcePaymentId: null, duzp: "2026-04-01", totalMinor: 20 },
          ],
        );
        expect(gptSolve.ok).toBe(true);
        if (gptSolve.ok) {
          expect(gptSolve.uncoveredByPayment.get("s1")).toBe(0);
          expect(gptSolve.uncoveredByPayment.get("s2")).toBe(0);
        }
        const claudeSolve = reconcileProformaTaxDocsToSlots(
          [
            { paymentId: "p1", paidAt: "2026-04-01", amountMinor: 500 },
            { paymentId: "p2", paidAt: "2026-04-01", amountMinor: 300 },
          ],
          [
            { sourcePaymentId: null, duzp: "2026-04-01", totalMinor: 200 },
            { sourcePaymentId: null, duzp: "2026-04-01", totalMinor: 500 },
          ],
        );
        expect(claudeSolve.ok).toBe(true);
        if (claudeSolve.ok) {
          expect(claudeSolve.uncoveredByPayment.get("p1")).toBe(0);
          expect(claudeSolve.uncoveredByPayment.get("p2")).toBe(100);
        }
        const badSolve = reconcileProformaTaxDocsToSlots(
          [
            { paymentId: "p1", paidAt: "2026-04-01", amountMinor: 100 },
            { paymentId: "p2", paidAt: "2026-04-01", amountMinor: 100 },
          ],
          [{ sourcePaymentId: null, duzp: "2026-04-01", totalMinor: 150 }],
        );
        expect(badSolve.ok).toBe(false);

        // 17b. Storno příjmu PŘED stornem vratky nesmí vytvořit fantomové paidMinor
        const orderPf = await createOrIssueDocument({
          company,
          action: "issue",
          docType: "proforma",
          customer: { name: "Klient Pořadí", street: "P 1", city: "Praha", zip: "11000" },
          issueDate: "2026-04-01",
          duzp: "2026-04-01",
          dueDate: "2026-04-15",
          paymentMethod: "bank_transfer",
          currency: "CZK",
          vatMode: "standard",
          items: [{ description: "Záloha", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100_000, vatRate: 0 }],
        });
        let orderInPayId = "";
        await db.transaction(async (tx) => {
          const lockedOrd = await lockInvoice(tx, companyId, orderPf.id);
          const rec = await recordInvoicePayment(tx, {
            companyId,
            invoice: lockedOrd!,
            allocMinor: 100_000,
            currency: "CZK",
            paidAt: "2026-04-02",
            method: "bank_transfer",
            variableSymbol: "920260017",
            note: "Příjem 1000 Kč",
          });
          orderInPayId = rec.paymentId;
        });
        const orderOutPayId = crypto.randomUUID();
        await db.insert(payments).values({
          id: orderOutPayId,
          companyId,
          direction: "out",
          amountMinor: 20_000,
          currency: "CZK",
          paidAt: "2026-04-03",
          method: "bank_transfer",
          originInvoiceId: orderPf.id,
          counterpartySnapshotJson: JSON.stringify({ name: "Klient Pořadí" }),
          note: "Vratka 200 Kč",
          createdAt: now,
        });
        await db.insert(paymentAllocations).values({
          id: crypto.randomUUID(),
          paymentId: orderOutPayId,
          invoiceId: orderPf.id,
          amountMinor: 20_000,
          createdAt: now,
        });
        await db.update(invoices).set({ paidMinor: 80_000 }).where(eq(invoices.id, orderPf.id));
        // Nejprve stornujeme příjem (1000 Kč), pak vratku (200 Kč)
        await db.transaction((tx) => reverseInvoicePayment(tx, companyId, orderInPayId));
        await db.transaction((tx) => reverseInvoicePayment(tx, companyId, orderOutPayId));
        const [orderPfAfter] = await db.select().from(invoices).where(eq(invoices.id, orderPf.id));
        expect(orderPfAfter.paidMinor).toBe(0);
        expect(orderPfAfter.paidAt).toBeNull();
        // Po stornu obou plateb lze zálohu čistě stornovat
        await cancelIssuedDocument({ companyId, invoiceId: orderPf.id, reason: "Čisté storno" });

        // 17c. Hotovostní platba zálohy s haléři (599,50 Kč) -> DD bez hotovostního zaokrouhlení
        const cashHalPf = await createOrIssueDocument({
          company,
          action: "issue",
          docType: "proforma",
          customer: { name: "Klient Haléře", street: "H 1", city: "Praha", zip: "11000" },
          issueDate: "2026-04-01",
          duzp: "2026-04-01",
          dueDate: "2026-04-15",
          paymentMethod: "cash",
          currency: "CZK",
          vatMode: "standard",
          items: [{ description: "Služba", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100_000, vatRate: 21 }],
        });
        await db.transaction(async (tx) => {
          const lockedCh = await lockInvoice(tx, companyId, cashHalPf.id);
          await recordInvoicePayment(tx, {
            companyId,
            invoice: lockedCh!,
            allocMinor: 59_950,
            currency: "CZK",
            paidAt: "2026-04-02",
            method: "cash",
            variableSymbol: "920260018",
            note: "Hotovost 599,50 Kč",
          });
        });
        const cashHalTd = await issueAdvanceTaxDocument({ company, proformaId: cashHalPf.id });
        const [cashHalTdRow] = await db
          .select()
          .from(invoices)
          .where(eq(invoices.id, cashHalTd.id));
        expect(cashHalTdRow.totalMinor).toBe(59_950);
        expect(cashHalTdRow.roundingMinor).toBe(0);

        // 17d. Import vyúčtování se zdaněnou zálohou (1000+210, záloha 500+105) -> ISDOC & POHODA bez dvojí DPH,
        // + ochrana platby pod DD při retry, + odpojení přemapované platby, + historický nealokovaný příjem + vratka,
        // + přeskočená konfliktní faktura neshodí bankovní/pokladní FK!
        const taxedImportBundle = manymiImportBundleSchema.parse({
          version: 1,
          source: "idoklad_api_v3",
          exportedAt: now,
          company: { name: company.name, ico: company.ico, dic: company.dic, vatPayer: true },
          cashRegisters: [{ externalId: "cr:r10", name: "Pokladna R10", currency: "CZK", initialBalanceMinor: 0, isDefault: false }],
          invoices: [
            {
              externalId: "proforma:r10-pf",
              docType: "proforma",
              number: "ZF-R10-1",
              status: "issued",
              issueDate: "2026-05-01",
              duzp: "2026-05-01",
              dueDate: "2026-05-15",
              currency: "CZK",
              vatMode: "standard",
              customer: { name: "Klient R10", street: "R 1", city: "Praha", zip: "11000" },
              subtotalMinor: 50_000,
              vatTotalMinor: 10_500,
              totalMinor: 60_500,
              paidMinor: 60_500,
              paidAt: "2026-05-02",
              items: [{ description: "Záloha", quantityMilli: 1000, unit: "ks", unitPriceMinor: 50_000, priceType: "without_vat", vatRate: 21, subtotalMinor: 50_000, vatMinor: 10_500, totalMinor: 60_500 }],
            },
            {
              externalId: "tax_document:r10-td",
              docType: "tax_document",
              number: "DD-R10-1",
              status: "issued",
              issueDate: "2026-05-02",
              duzp: "2026-05-02",
              dueDate: "2026-05-02",
              currency: "CZK",
              vatMode: "standard",
              relatedExternalId: "proforma:r10-pf",
              customer: { name: "Klient R10", street: "R 1", city: "Praha", zip: "11000" },
              subtotalMinor: 50_000,
              vatTotalMinor: 10_500,
              totalMinor: 60_500,
              paidMinor: 60_500,
              paidAt: "2026-05-02",
              items: [{ description: "Zdaněná záloha", quantityMilli: 1000, unit: "ks", unitPriceMinor: 50_000, priceType: "without_vat", vatRate: 21, subtotalMinor: 50_000, vatMinor: 10_500, totalMinor: 60_500 }],
            },
            {
              externalId: "invoice:r10-final",
              docType: "invoice",
              number: "FV-R10-1",
              status: "issued",
              issueDate: "2026-05-10",
              duzp: "2026-05-10",
              dueDate: "2026-05-24",
              currency: "CZK",
              vatMode: "standard",
              relatedExternalId: "proforma:r10-pf",
              settledProformaExternalIds: ["proforma:r10-pf"],
              proformaDeductionMinor: 60_500,
              advanceDeductions: [
                {
                  sourceProformaExternalId: "proforma:r10-pf",
                  sourceTaxDocumentExternalId: "tax_document:r10-td",
                  sourceNumber: "DD-R10-1",
                  sourceDate: "2026-05-02",
                  taxRate: 21,
                  baseMinor: 50_000,
                  vatMinor: 10_500,
                  totalMinor: 60_500,
                  wasTaxed: true,
                },
              ],
              customer: { name: "Klient R10", street: "R 1", city: "Praha", zip: "11000" },
              subtotalMinor: 100_000,
              vatTotalMinor: 10_500,
              totalMinor: 60_500,
              paidMinor: 0,
              items: [{ description: "Dodávka", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100_000, priceType: "without_vat", vatRate: 21, subtotalMinor: 100_000, vatMinor: 21_000, totalMinor: 121_000 }],
            },
            // Konfliktní druhá vyúčtovací faktura k téže záloze — musí být přeskočena BEZ FK pádu banky/pokladny
            {
              externalId: "invoice:r10-conflict",
              docType: "invoice",
              number: "FV-R10-CONFLICT",
              status: "issued",
              issueDate: "2026-05-11",
              duzp: "2026-05-11",
              dueDate: "2026-05-25",
              currency: "CZK",
              vatMode: "standard",
              relatedExternalId: "proforma:r10-pf",
              settledProformaExternalIds: ["proforma:r10-pf"],
              customer: { name: "Klient R10", street: "R 1", city: "Praha", zip: "11000" },
              subtotalMinor: 100_000,
              vatTotalMinor: 21_000,
              totalMinor: 121_000,
              paidMinor: 0,
              items: [{ description: "Duplicitní", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100_000, priceType: "without_vat", vatRate: 21, subtotalMinor: 100_000, vatMinor: 21_000, totalMinor: 121_000 }],
            },
            // Faktura s historickým nealokovaným příjmem 1000 Kč a vratkou 200 Kč (zdrojová hlavička nese čistých 800 Kč)
            {
              externalId: "invoice:r10-hist",
              docType: "invoice",
              number: "FV-R10-HIST",
              status: "issued",
              issueDate: "2026-05-01",
              duzp: "2026-05-01",
              dueDate: "2026-05-15",
              currency: "CZK",
              vatMode: "standard",
              customer: { name: "Klient Hist", street: "H 1", city: "Praha", zip: "11000" },
              subtotalMinor: 100_000,
              vatTotalMinor: 0,
              totalMinor: 100_000,
              paidMinor: 80_000,
              paidAt: "2026-05-03",
              items: [{ description: "Historie", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100_000, priceType: "without_vat", vatRate: 0, subtotalMinor: 100_000, vatMinor: 0, totalMinor: 100_000 }],
            },
          ],
          payments: [
            {
              externalId: "pay:r10-hist-refund",
              direction: "out",
              amountMinor: 20_000,
              currency: "CZK",
              paidAt: "2026-05-05",
              method: "bank_transfer",
              variableSymbol: "1001",
              note: "Částečná vratka",
              invoiceExternalId: "invoice:r10-hist",
            },
            {
              externalId: "pay:r10-wrong-type4",
              direction: "in",
              amountMinor: 10_000,
              currency: "CZK",
              paidAt: "2026-05-06",
              method: "bank_transfer",
              variableSymbol: "1002",
              note: "Starý chybný typ 4",
              invoiceExternalId: "invoice:r10-final",
            },
          ],
          bankTransactions: [
            {
              externalId: "btx:r10-conflict",
              direction: "credit",
              amountMinor: 121_000,
              currency: "CZK",
              bookedAt: "2026-05-12",
              counterpartyName: "Klient R10",
              matchStatus: "matched",
              matchedInvoiceExternalId: "invoice:r10-conflict",
            },
          ],
          cashVouchers: [
            {
              externalId: "cv:r10-conflict",
              cashRegisterExternalId: "cr:r10",
              number: "PPD-R10-CONF",
              direction: "in",
              amountMinor: 121_000,
              currency: "CZK",
              issuedAt: "2026-05-12",
              counterpartyName: "Klient R10",
              description: "Konfliktní vazba",
              invoiceExternalId: "invoice:r10-conflict",
            },
          ],
        });

        const r10Res = await executeImportBundle({
          bundle: taxedImportBundle,
          userId: importUserId,
          userEmail: "imp@test.cz",
          options: { targetMode: "existing_company", existingCompanyId: companyId },
        });
        expect(r10Res.warnings.some((w) => w.includes("FV-R10-CONFLICT"))).toBe(true);

        // Ověříme ISDOC a POHODA export importované vyúčtovací faktury FV-R10-1
        const [r10FinalInv] = await db
          .select()
          .from(invoices)
          .where(and(eq(invoices.companyId, companyId), eq(invoices.number, "FV-R10-1")));
        const r10FinalItems = await db
          .select()
          .from(invoiceItems)
          .where(eq(invoiceItems.invoiceId, r10FinalInv.id));
        const r10FinalDeds = await db
          .select()
          .from(invoiceAdvanceDeductions)
          .where(eq(invoiceAdvanceDeductions.invoiceId, r10FinalInv.id));
        expect(r10FinalDeds).toHaveLength(1);
        expect(r10FinalDeds[0].wasTaxed).toBe(true);
        expect(r10FinalDeds[0].baseMinor).toBe(50_000);
        expect(r10FinalDeds[0].vatMinor).toBe(10_500);
        expect(r10FinalDeds[0].totalMinor).toBe(60_500);
        expect(r10FinalDeds[0].sourceTaxDocumentId).toBeTruthy();

        const r10Exportable = {
          ...r10FinalInv,
          vatMode: r10FinalInv.vatMode as "standard",
          vatRegime: "domestic" as const,
          supplier: JSON.parse(r10FinalInv.supplierSnapshotJson),
          customer: JSON.parse(r10FinalInv.customerSnapshotJson),
          bank: JSON.parse(r10FinalInv.bankSnapshotJson),
          advanceDeductions: r10FinalDeds.map((d) => ({
            ...d,
            sourceProformaNumber: "ZF-R10-1",
          })),
          items: r10FinalItems.map((it) => ({ ...it, taxCategory: "standard" as const })),
        };
        const r10Isdoc = buildIsdocXml(r10Exportable);
        expect(r10Isdoc).toContain("<TaxedDeposits>");
        expect(r10Isdoc).toContain("<TaxableDepositAmount>500.00</TaxableDepositAmount>");
        expect(r10Isdoc).toContain("<TaxInclusiveDepositAmount>605.00</TaxInclusiveDepositAmount>");
        expect(r10Isdoc).toContain("<AlreadyClaimedTaxAmount>105.00</AlreadyClaimedTaxAmount>");
        expect(r10Isdoc).toContain("<DifferenceTaxAmount>105.00</DifferenceTaxAmount>");
        expect(r10Isdoc).toContain("<TaxAmount>210.00</TaxAmount>\n  </TaxTotal>");
        expect(r10Isdoc).toContain("<PayableAmount>605.00</PayableAmount>");

        const r10Pohoda = buildPohodaXml(company.ico, [r10Exportable]);
        expect(r10Pohoda).toContain("<inv:invoiceAdvancePaymentItem>");
        expect(r10Pohoda).toContain("<typ:number>ZF-R10-1</typ:number>");
        expect(r10Pohoda).toContain("<typ:price>-500.00</typ:price>");
        expect(r10Pohoda).toContain("<typ:priceVAT>-105.00</typ:priceVAT>");
        expect(r10Pohoda).toContain("<typ:priceSum>-605.00</typ:priceSum>");

        // POHODA historická sazba 15% + ruční odpočet bez <inv:sourceDocument>
        const pohodaHist = buildPohodaXml(company.ico, [
          {
            ...r10Exportable,
            advanceDeductions: [
              {
                sourceNumber: "DD-HIST",
                sourceProformaId: null,
                sourceTaxDocumentId: null,
                taxRate: 15,
                baseMinor: 10_000,
                vatMinor: 1_500,
                totalMinor: 11_500,
                wasTaxed: true,
              },
            ],
          },
        ]);
        expect(pohodaHist).not.toContain("<inv:sourceDocument>");
        expect(pohodaHist).toContain("<inv:rateVAT>historyLow</inv:rateVAT>");
        expect(pohodaHist).toContain("<inv:percentVAT>15</inv:percentVAT>");

        // Bankovní pohyb odkazující na přeskočenou konfliktní fakturu musí být uložen jako unmatched (nikoli matched!)
        const [btxConflict] = await db
          .select()
          .from(bankTransactions)
          .where(
            and(
              eq(bankTransactions.companyId, companyId),
              eq(bankTransactions.counterpartyName, "Klient R10"),
            ),
          );
        expect(btxConflict.matchedInvoiceId).toBeNull();
        expect(btxConflict.matchStatus).toBe("unmatched");

        // Historický nealokovaný příjem 1000 Kč + vratka 200 Kč => čistých 800 Kč (bez dvojího odečtu) a legacyPaidMinor=1000 Kč
        const [r10HistInv] = await db
          .select()
          .from(invoices)
          .where(and(eq(invoices.companyId, companyId), eq(invoices.number, "FV-R10-HIST")));
        expect(r10HistInv.paidMinor).toBe(80_000);
        expect(r10HistInv.legacyPaidMinor).toBe(100_000);
        expect(r10HistInv.paidAt?.slice(0, 10)).toBe("2026-05-03");

        // Přemapování dříve chybně alokované platby (`pay:r10-wrong-type4`) na `invoiceExternalId: null`
        // musí odstranit starou alokaci a srovnat `FV-R10-1.paidMinor` zpět na 0!
        expect(r10FinalInv.paidMinor).toBe(10_000);
        await executeImportBundle({
          bundle: {
            ...taxedImportBundle,
            payments: [
              {
                externalId: "pay:r10-wrong-type4",
                direction: "in",
                amountMinor: 10_000,
                currency: "CZK",
                paidAt: "2026-05-06",
                method: "bank_transfer",
                variableSymbol: "1002",
                note: "Opravený typ 4 -> nenavázaná",
                invoiceExternalId: null,
              },
            ],
            bankTransactions: [],
            cashVouchers: [],
          },
          userId: importUserId,
          userEmail: "imp@test.cz",
          options: { targetMode: "existing_company", existingCompanyId: companyId },
        });
        const [r10FinalAfterUnlink] = await db
          .select()
          .from(invoices)
          .where(eq(invoices.id, r10FinalInv.id));
        expect(r10FinalAfterUnlink.paidMinor).toBe(0);
        expect(r10FinalAfterUnlink.paidAt).toBeNull();

        // Ochrana platby pod vystaveným DD při retry: pokus o přesun platby zálohy na jinou fakturu musí být odmítnut
        const protBundle = manymiImportBundleSchema.parse({
          version: 1,
          source: "idoklad_api_v3",
          exportedAt: now,
          company: { name: company.name, ico: company.ico, dic: company.dic, vatPayer: true },
          invoices: [
            {
              externalId: "proforma:r10-prot-pf",
              docType: "proforma",
              number: "ZF-R10-PROT",
              status: "issued",
              issueDate: "2026-05-01",
              duzp: "2026-05-01",
              dueDate: "2026-05-15",
              currency: "CZK",
              vatMode: "standard",
              customer: { name: "Klient Prot", street: "P 1", city: "Praha", zip: "11000" },
              subtotalMinor: 100_000,
              vatTotalMinor: 21_000,
              totalMinor: 121_000,
              paidMinor: 0,
              items: [{ description: "Záloha", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100_000, priceType: "without_vat", vatRate: 21, subtotalMinor: 100_000, vatMinor: 21_000, totalMinor: 121_000 }],
            },
            {
              externalId: "invoice:r10-prot-other",
              docType: "invoice",
              number: "FV-R10-OTHER",
              status: "issued",
              issueDate: "2026-05-01",
              duzp: "2026-05-01",
              dueDate: "2026-05-15",
              currency: "CZK",
              vatMode: "standard",
              customer: { name: "Klient Prot", street: "P 1", city: "Praha", zip: "11000" },
              subtotalMinor: 100_000,
              vatTotalMinor: 21_000,
              totalMinor: 121_000,
              paidMinor: 0,
              items: [{ description: "Jiná", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100_000, priceType: "without_vat", vatRate: 21, subtotalMinor: 100_000, vatMinor: 21_000, totalMinor: 121_000 }],
            },
          ],
          payments: [
            {
              externalId: "pay:r10-prot",
              direction: "in",
              amountMinor: 121_000,
              currency: "CZK",
              paidAt: "2026-05-02",
              method: "bank_transfer",
              variableSymbol: "2001",
              note: "Úhrada zálohy",
              invoiceExternalId: "proforma:r10-prot-pf",
            },
          ],
        });
        await executeImportBundle({
          bundle: protBundle,
          userId: importUserId,
          userEmail: "imp@test.cz",
          options: { targetMode: "existing_company", existingCompanyId: companyId },
        });
        const [protPf] = await db
          .select()
          .from(invoices)
          .where(and(eq(invoices.companyId, companyId), eq(invoices.number, "ZF-R10-PROT")));
        await issueAdvanceTaxDocument({ company, proformaId: protPf.id });
        const retryMoveRes = await executeImportBundle({
          bundle: {
            ...protBundle,
            payments: [
              {
                ...protBundle.payments[0],
                invoiceExternalId: "invoice:r10-prot-other",
              },
            ],
          },
          userId: importUserId,
          userEmail: "imp@test.cz",
          options: { targetMode: "existing_company", existingCompanyId: companyId },
        });
        expect(retryMoveRes.warnings.some((w) => w.includes("chráněno navázaným dokladem"))).toBe(true);
        const [protPfStillPaid] = await db.select().from(invoices).where(eq(invoices.id, protPf.id));
        expect(protPfStillPaid.paidMinor).toBe(121_000);

        // Stornovaná importovaná vyúčtovací faktura při re-importu nesmí přepnout zálohu zpět na converted
        await cancelIssuedDocument({
          companyId,
          invoiceId: r10FinalInv.id,
          reason: "Storno po importu",
        });
        const [r10PfReopened] = await db
          .select()
          .from(invoices)
          .where(and(eq(invoices.companyId, companyId), eq(invoices.number, "ZF-R10-1")));
        expect(r10PfReopened.quoteStatus).toBe("open");
        await executeImportBundle({
          bundle: {
            ...taxedImportBundle,
            invoices: taxedImportBundle.invoices.filter((i) => i.externalId !== "invoice:r10-conflict"),
            payments: [],
            bankTransactions: [],
            cashVouchers: [],
          },
          userId: importUserId,
          userEmail: "imp@test.cz",
          options: { targetMode: "existing_company", existingCompanyId: companyId },
        });
        const [r10PfStillOpen] = await db
          .select()
          .from(invoices)
          .where(eq(invoices.id, r10PfReopened.id));
        expect(r10PfStillOpen.quoteStatus).toBe("open");

        // 18. Round 11 regrese:
        // 18a. 9-group 27-item 3-partition solver v reconcileProformaTaxDocsToSlots
        const nineGroups = [
          [72, 27, 42],
          [53, 40, 67],
          [30, 69, 28],
          [39, 38, 45],
          [72, 55, 50],
          [25, 68, 75],
          [38, 33, 28],
          [47, 66, 65],
          [24, 51, 62],
        ];
        const nineSolve = reconcileProformaTaxDocsToSlots(
          nineGroups.map((g, i) => ({
            paymentId: `g${i}`,
            paidAt: "2026-05-01",
            amountMinor: g.reduce((a, b) => a + b, 0),
          })),
          nineGroups.flat().map((v) => ({
            sourcePaymentId: null,
            duzp: "2026-05-01",
            totalMinor: v,
          })),
        );
        expect(nineSolve.ok).toBe(true);

        // 18b. Payments-only re-import (`importInvoices: false`) nesmí smazat platné alokace!
        await executeImportBundle({
          bundle: { ...protBundle, invoices: [] },
          userId: importUserId,
          userEmail: "imp@test.cz",
          options: {
            targetMode: "existing_company",
            existingCompanyId: companyId,
            importInvoices: false,
            importPayments: true,
          },
        });
        const [protPfAfterPayOnly] = await db.select().from(invoices).where(eq(invoices.id, protPf.id));
        expect(protPfAfterPayOnly.paidMinor).toBe(121_000);

        // 18c. Nezávislý historický zůstatek (100 z 2026-01-01) + příjem 1000 (03-10) + vratka 200 (03-12):
        // storno příjmu PŘED vratkou musí obnovit přesně 100 s datem 2026-01-01 (nikoli 0 ani 03-10!)
        // + Claude P2-1: záznam nové úhrady po stornu příjmu při zbytkové vratce nesmí vyrobit přeplatek!
        const legInv = await createOrIssueDocument({
          company,
          action: "issue",
          docType: "invoice",
          customer: { name: "Klient Legacy", street: "L 1", city: "Praha", zip: "11000" },
          issueDate: "2026-01-01",
          duzp: "2026-01-01",
          dueDate: "2026-01-15",
          paymentMethod: "bank_transfer",
          currency: "CZK",
          vatMode: "standard",
          items: [{ description: "Služba", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100_000, vatRate: 21 }],
        });
        await db
          .update(invoices)
          .set({ paidMinor: 10_000, paidAt: "2026-01-01", legacyPaidMinor: 10_000, legacyPaidAt: "2026-01-01" })
          .where(eq(invoices.id, legInv.id));
        let legInId = "";
        await db.transaction(async (tx) => {
          const l = await lockInvoice(tx, companyId, legInv.id);
          const rec = await recordInvoicePayment(tx, {
            companyId,
            invoice: l!,
            allocMinor: 100_000,
            currency: "CZK",
            paidAt: "2026-03-10",
            method: "bank_transfer",
            variableSymbol: "920260019",
            note: "Příjem 1000",
          });
          legInId = rec.paymentId;
        });
        const legOutId = crypto.randomUUID();
        await db.insert(payments).values({
          id: legOutId,
          companyId,
          direction: "out",
          amountMinor: 20_000,
          currency: "CZK",
          paidAt: "2026-03-12",
          method: "bank_transfer",
          originInvoiceId: legInv.id,
          counterpartySnapshotJson: JSON.stringify({ name: "Klient Legacy" }),
          note: "Vratka 200",
          createdAt: now,
        });
        await db.insert(paymentAllocations).values({
          id: crypto.randomUUID(),
          paymentId: legOutId,
          invoiceId: legInv.id,
          amountMinor: 20_000,
          createdAt: now,
        });
        await db.update(invoices).set({ paidMinor: 90_000 }).where(eq(invoices.id, legInv.id));
        // Stornujeme příjem první -> paidMinor=0, pak zapíšeme novou platbu 1000 -> 90_000 (10k legacy + 100k - 20k),
        // pak stornujeme novou platbu i vratku -> přesně 10_000 z 2026-01-01!
        await db.transaction((tx) => reverseInvoicePayment(tx, companyId, legInId));
        const [legMid] = await db.select().from(invoices).where(eq(invoices.id, legInv.id));
        expect(legMid.paidMinor).toBe(0);
        let legIn2Id = "";
        await db.transaction(async (tx) => {
          const l = await lockInvoice(tx, companyId, legInv.id);
          const rec = await recordInvoicePayment(tx, {
            companyId,
            invoice: l!,
            allocMinor: 100_000,
            currency: "CZK",
            paidAt: "2026-03-15",
            method: "bank_transfer",
            variableSymbol: "920260019",
            note: "Nový příjem 1000",
          });
          legIn2Id = rec.paymentId;
        });
        const [legAfterNewPay] = await db.select().from(invoices).where(eq(invoices.id, legInv.id));
        expect(legAfterNewPay.paidMinor).toBe(90_000);
        await db.transaction((tx) => reverseInvoicePayment(tx, companyId, legIn2Id));
        await db.transaction((tx) => reverseInvoicePayment(tx, companyId, legOutId));
        const [legFinal] = await db.select().from(invoices).where(eq(invoices.id, legInv.id));
        expect(legFinal.paidMinor).toBe(10_000);
        expect(legFinal.paidAt?.slice(0, 10)).toBe("2026-01-01");

        // 18d. Storno platby nesmí smazat jedinou úhradu pod nenavázaným (importovaným) DD zálohy (409)
        const unlinkedTdPf = await createOrIssueDocument({
          company,
          action: "issue",
          docType: "proforma",
          customer: { name: "Klient Unlinked DD", street: "U 1", city: "Praha", zip: "11000" },
          issueDate: "2026-04-01",
          duzp: "2026-04-01",
          dueDate: "2026-04-15",
          paymentMethod: "bank_transfer",
          currency: "CZK",
          vatMode: "standard",
          items: [{ description: "Záloha", quantityMilli: 1000, unit: "ks", unitPriceMinor: 50_000, vatRate: 21 }],
        });
        let unlinkedPayId = "";
        await db.transaction(async (tx) => {
          const l = await lockInvoice(tx, companyId, unlinkedTdPf.id);
          const rec = await recordInvoicePayment(tx, {
            companyId,
            invoice: l!,
            allocMinor: 60_500,
            currency: "CZK",
            paidAt: "2026-04-02",
            method: "bank_transfer",
            variableSymbol: "920260020",
            note: "Úhrada 605 Kč",
          });
          unlinkedPayId = rec.paymentId;
        });
        const unlinkedTd = await issueAdvanceTaxDocument({ company, proformaId: unlinkedTdPf.id });
        // Simulujeme importovaný DD bez sourcePaymentId
        await db.update(invoices).set({ sourcePaymentId: null }).where(eq(invoices.id, unlinkedTd.id));
        await expect(
          db.transaction((tx) => reverseInvoicePayment(tx, companyId, unlinkedPayId)),
        ).rejects.toThrow(/nepokrytý daňový doklad/);

        // 18e. ISDOC fallback s 1haléřovým zdrojovým rozdílem i přesná nula v cizí měně
        const isdocSourceRounded = buildIsdocXml({
          ...r10Exportable,
          vatBreakdownJson: null,
          items: [
            {
              description: "Zdrojově zaokrouhleno",
              quantityMilli: 1000,
              unit: "ks",
              unitPriceMinor: 99_999,
              priceType: "without_vat",
              vatRate: 21,
              taxCategory: "standard",
              subtotalMinor: 100_000,
              vatMinor: 21_000,
              totalMinor: 121_000,
            },
          ],
        });
        expect(isdocSourceRounded).toContain("<AlreadyClaimedTaxAmount>105.00</AlreadyClaimedTaxAmount>");
        expect(isdocSourceRounded).toContain("<DifferenceTaxAmount>105.00</DifferenceTaxAmount>");

        // 19. Round 12 regrese:
        // 19a. Dvoufázový import (faktury -> úhrady) + pořadí plateb (příjem/vratka) + přidání platby k legacy zůstatku
        const r12SplitBundle = manymiImportBundleSchema.parse({
          version: 1,
          source: "idoklad_api_v3",
          exportedAt: now,
          company: { name: "Test R12", ico: "12345678", dic: "CZ12345678", vatPayer: true },
          bankAccounts: [],
          sequences: [],
          contacts: [],
          catalogItems: [],
          invoices: [
            {
              externalId: "invoice:r12-split",
              docType: "invoice",
              number: "FV-R12-SPLIT",
              status: "issued",
              issueDate: "2026-05-01",
              duzp: "2026-05-01",
              dueDate: "2026-05-15",
              currency: "CZK",
              vatMode: "standard",
              customer: { name: "Klient Split", street: "S 1", city: "Praha", zip: "11000" },
              subtotalMinor: 100_000,
              vatTotalMinor: 0,
              totalMinor: 100_000,
              paidMinor: 40_000,
              paidAt: "2026-05-02",
              items: [{ description: "Služba", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100_000, priceType: "without_vat", vatRate: 0, subtotalMinor: 100_000, vatMinor: 0, totalMinor: 100_000 }],
            },
            {
              externalId: "proforma:r12-settled",
              docType: "proforma",
              number: "ZF-R12-SETTLED",
              status: "issued",
              issueDate: "2026-05-01",
              duzp: "2026-05-01",
              dueDate: "2026-05-15",
              currency: "CZK",
              vatMode: "standard",
              customer: { name: "Klient PF", street: "P 1", city: "Praha", zip: "11000" },
              subtotalMinor: 50_000,
              vatTotalMinor: 0,
              totalMinor: 50_000,
              paidMinor: 50_000,
              paidAt: "2026-05-05",
              items: [{ description: "Záloha", quantityMilli: 1000, unit: "ks", unitPriceMinor: 50_000, priceType: "without_vat", vatRate: 0, subtotalMinor: 50_000, vatMinor: 0, totalMinor: 50_000 }],
            },
            {
              externalId: "invoice:r12-settle",
              docType: "invoice",
              number: "FV-R12-SETTLE",
              status: "issued",
              issueDate: "2026-05-20",
              duzp: "2026-05-20",
              dueDate: "2026-06-03",
              currency: "CZK",
              vatMode: "standard",
              relatedExternalId: "proforma:r12-settled",
              settledProformaExternalIds: ["proforma:r12-settled"],
              proformaDeductionMinor: 50_000,
              customer: { name: "Klient PF", street: "P 1", city: "Praha", zip: "11000" },
              subtotalMinor: 100_000,
              vatTotalMinor: 0,
              totalMinor: 50_000,
              paidMinor: 0,
              items: [{ description: "Dodávka", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100_000, priceType: "without_vat", vatRate: 0, subtotalMinor: 100_000, vatMinor: 0, totalMinor: 100_000 }],
            },
          ],
          recurringInvoices: [],
          payments: [
            {
              externalId: "pay:r12-split-1",
              direction: "in",
              amountMinor: 40_000,
              currency: "CZK",
              paidAt: "2026-05-02",
              method: "bank_transfer",
              variableSymbol: "1201",
              note: "Záloha 400",
              invoiceExternalId: "invoice:r12-split",
            },
            {
              externalId: "pay:r12-pf-pre",
              direction: "in",
              amountMinor: 50_000,
              currency: "CZK",
              paidAt: "2026-05-05",
              method: "bank_transfer",
              variableSymbol: "1202",
              note: "Úhrada zálohy před DUZP vyúčtování",
              invoiceExternalId: "proforma:r12-settled",
            },
          ],
          purchases: [],
          bankTransactions: [],
          cashRegisters: [],
          cashVouchers: [],
          warnings: [],
        });
        // Průchod 1: pouze faktury (`importPayments: false`) -> legacyPaidMinor musí zůstat NULL!
        await executeImportBundle({
          bundle: r12SplitBundle,
          userId: importUserId,
          userEmail: "imp@test.cz",
          options: {
            targetMode: "existing_company",
            existingCompanyId: companyId,
            importInvoices: true,
            importPayments: false,
          },
        });
        const [r12SplitP1] = await db
          .select()
          .from(invoices)
          .where(and(eq(invoices.companyId, companyId), eq(invoices.number, "FV-R12-SPLIT")));
        expect(r12SplitP1.paidMinor).toBe(40_000);
        expect(r12SplitP1.legacyPaidMinor).toBeNull();

        // Průchod 2: pouze úhrady s prázdným `invoices: []` -> musí čistě zafixovat legacyPaidMinor=0
        // a současně přijmout pre-DUZP platbu na dříve importovanou vyúčtovanou zálohu!
        const r12Pass2Report = await executeImportBundle({
          bundle: { ...r12SplitBundle, invoices: [] },
          userId: importUserId,
          userEmail: "imp@test.cz",
          options: {
            targetMode: "existing_company",
            existingCompanyId: companyId,
            importInvoices: false,
            importPayments: true,
          },
        });
        expect(r12Pass2Report.warnings).toHaveLength(0);
        const [r12SplitP2] = await db.select().from(invoices).where(eq(invoices.id, r12SplitP1.id));
        expect(r12SplitP2.paidMinor).toBe(40_000);
        expect(r12SplitP2.legacyPaidMinor).toBe(0);
        // Doplatek 600 Kč -> přesně 1000 Kč (žádný přeplatek!), pak storno první 400 Kč -> přesně 600 Kč!
        await db.transaction(async (tx) => {
          const l = await lockInvoice(tx, companyId, r12SplitP1.id);
          await recordInvoicePayment(tx, {
            companyId,
            invoice: l!,
            allocMinor: 60_000,
            currency: "CZK",
            paidAt: "2026-05-10",
            method: "bank_transfer",
            variableSymbol: "1201",
            note: "Doplatek 600",
          });
        });
        const [r12SplitFull] = await db.select().from(invoices).where(eq(invoices.id, r12SplitP1.id));
        expect(r12SplitFull.paidMinor).toBe(100_000);
        const [splitPay1] = await db
          .select({ id: payments.id })
          .from(payments)
          .where(and(eq(payments.companyId, companyId), eq(payments.note, "Záloha 400")));
        await db.transaction((tx) => reverseInvoicePayment(tx, companyId, splitPay1.id));
        const [r12SplitRev] = await db.select().from(invoices).where(eq(invoices.id, r12SplitP1.id));
        expect(r12SplitRev.paidMinor).toBe(60_000);

        // 19b. Pořadí plateb (příjem/vratka) + přidání nové platby k existujícímu legacy zůstatku + změna amountMinor
        const r12OrderBundle = manymiImportBundleSchema.parse({
          ...r12SplitBundle,
          invoices: [
            {
              externalId: "invoice:r12-ord1",
              docType: "invoice",
              number: "FV-R12-ORD1",
              status: "issued",
              issueDate: "2026-05-01",
              duzp: "2026-05-01",
              dueDate: "2026-05-15",
              currency: "CZK",
              vatMode: "standard",
              customer: { name: "Klient Ord1", street: "O 1", city: "Praha", zip: "11000" },
              subtotalMinor: 120_000,
              vatTotalMinor: 0,
              totalMinor: 120_000,
              paidMinor: 90_000,
              paidAt: "2026-05-03",
              items: [{ description: "Služba", quantityMilli: 1000, unit: "ks", unitPriceMinor: 120_000, priceType: "without_vat", vatRate: 0, subtotalMinor: 120_000, vatMinor: 0, totalMinor: 120_000 }],
            },
            {
              externalId: "invoice:r12-ord2",
              docType: "invoice",
              number: "FV-R12-ORD2",
              status: "issued",
              issueDate: "2026-05-01",
              duzp: "2026-05-01",
              dueDate: "2026-05-15",
              currency: "CZK",
              vatMode: "standard",
              customer: { name: "Klient Ord2", street: "O 2", city: "Praha", zip: "11000" },
              subtotalMinor: 120_000,
              vatTotalMinor: 0,
              totalMinor: 120_000,
              paidMinor: 90_000,
              paidAt: "2026-05-03",
              items: [{ description: "Služba", quantityMilli: 1000, unit: "ks", unitPriceMinor: 120_000, priceType: "without_vat", vatRate: 0, subtotalMinor: 120_000, vatMinor: 0, totalMinor: 120_000 }],
            },
            {
              externalId: "invoice:r12-leg",
              docType: "invoice",
              number: "FV-R12-LEG",
              status: "issued",
              issueDate: "2026-05-01",
              duzp: "2026-05-01",
              dueDate: "2026-05-15",
              currency: "CZK",
              vatMode: "standard",
              customer: { name: "Klient Leg", street: "L 2", city: "Praha", zip: "11000" },
              subtotalMinor: 150_000,
              vatTotalMinor: 0,
              totalMinor: 150_000,
              paidMinor: 10_000,
              paidAt: "2026-05-02",
              items: [{ description: "Služba", quantityMilli: 1000, unit: "ks", unitPriceMinor: 150_000, priceType: "without_vat", vatRate: 0, subtotalMinor: 150_000, vatMinor: 0, totalMinor: 150_000 }],
            },
          ],
          payments: [
            // ORD1: příjem 1000 před vratkou 200
            { externalId: "pay:r12-o1-in", direction: "in", amountMinor: 100_000, currency: "CZK", paidAt: "2026-05-04", method: "bank_transfer", variableSymbol: "1211", note: "O1 in", invoiceExternalId: "invoice:r12-ord1" },
            { externalId: "pay:r12-o1-out", direction: "out", amountMinor: 20_000, currency: "CZK", paidAt: "2026-05-05", method: "bank_transfer", variableSymbol: "1211", note: "O1 out", invoiceExternalId: "invoice:r12-ord1" },
            // ORD2: vratka 200 PŘED příjmem 1000 — musí dát identický výsledek!
            { externalId: "pay:r12-o2-out", direction: "out", amountMinor: 20_000, currency: "CZK", paidAt: "2026-05-05", method: "bank_transfer", variableSymbol: "1212", note: "O2 out", invoiceExternalId: "invoice:r12-ord2" },
            { externalId: "pay:r12-o2-in", direction: "in", amountMinor: 100_000, currency: "CZK", paidAt: "2026-05-04", method: "bank_transfer", variableSymbol: "1212", note: "O2 in", invoiceExternalId: "invoice:r12-ord2" },
          ],
        });
        await executeImportBundle({
          bundle: r12OrderBundle,
          userId: importUserId,
          userEmail: "imp@test.cz",
          options: { targetMode: "existing_company", existingCompanyId: companyId },
        });
        const [ord1] = await db.select().from(invoices).where(and(eq(invoices.companyId, companyId), eq(invoices.number, "FV-R12-ORD1")));
        const [ord2] = await db.select().from(invoices).where(and(eq(invoices.companyId, companyId), eq(invoices.number, "FV-R12-ORD2")));
        const [legOnly] = await db.select().from(invoices).where(and(eq(invoices.companyId, companyId), eq(invoices.number, "FV-R12-LEG")));
        expect(ord1.paidMinor).toBe(90_000);
        expect(ord1.legacyPaidMinor).toBe(10_000);
        expect(ord2.paidMinor).toBe(90_000);
        expect(ord2.legacyPaidMinor).toBe(10_000);
        expect(legOnly.paidMinor).toBe(10_000);
        expect(legOnly.legacyPaidMinor).toBe(10_000);

        // Následný import: (a) přidá 1000 Kč na FV-R12-LEG -> musí být 1100 Kč (100 legacy + 1000),
        // (b) změní částku `pay:r12-o1-in` ze 1000 na 800 -> alokace i hlavička ORD1 se srovnají na 700 Kč (100 + 800 - 200)!
        await executeImportBundle({
          bundle: {
            ...r12OrderBundle,
            invoices: [],
            payments: [
              { externalId: "pay:r12-leg-new", direction: "in", amountMinor: 100_000, currency: "CZK", paidAt: "2026-05-08", method: "bank_transfer", variableSymbol: "1213", note: "Leg new", invoiceExternalId: "invoice:r12-leg" },
              { externalId: "pay:r12-o1-in", direction: "in", amountMinor: 80_000, currency: "CZK", paidAt: "2026-05-04", method: "bank_transfer", variableSymbol: "1211", note: "O1 in updated", invoiceExternalId: "invoice:r12-ord1" },
            ],
          },
          userId: importUserId,
          userEmail: "imp@test.cz",
          options: { targetMode: "existing_company", existingCompanyId: companyId, importInvoices: false, importPayments: true },
        });
        const [legAfterAdd] = await db.select().from(invoices).where(eq(invoices.id, legOnly.id));
        const [ord1AfterAmt] = await db.select().from(invoices).where(eq(invoices.id, ord1.id));
        expect(legAfterAdd.paidMinor).toBe(110_000);
        expect(ord1AfterAmt.paidMinor).toBe(70_000);

        // 19c. Source-rounded EUR přeplatek zálohy: ISDOC fallback musí použít historický LIFO kurz (-504 Kč, ne -546 Kč)
        // + POHODA historická česká 10% sazba musí použít `historyLow` + `percentVAT=10` + `<typ:priceLow>` (bez `historyThird`).
        const isdocEurLifoFallback = buildIsdocXml({
          ...r10Exportable,
          currency: "EUR",
          exchangeRate: "26.0000",
          exchangeRateAmount: 1,
          exchangeRateMilli: 26_000,
          vatBreakdownJson: null,
          subtotalMinor: 10_000,
          vatTotalMinor: -2_100,
          totalMinor: -12_100,
          proformaDeductionMinor: 24_200,
          items: [
            {
              description: "EUR zaokrouhleno o 1 cent",
              quantityMilli: 1000,
              unit: "ks",
              unitPriceMinor: 9_999,
              priceType: "without_vat",
              vatRate: 21,
              taxCategory: "standard",
              subtotalMinor: 10_000,
              vatMinor: 2_100,
              totalMinor: 12_100,
            },
          ],
          advanceDeductions: [
            {
              sourceNumber: "DD-EUR-HIST",
              sourceDate: "2026-04-01",
              taxRate: 21,
              baseMinor: 20_000,
              vatMinor: 4_200,
              totalMinor: 24_200,
              baseCzkMinor: 480_000,
              vatCzkMinor: 100_800,
              hasHistoricalCzk: true,
              wasTaxed: true,
            },
          ],
        });
        expect(isdocEurLifoFallback).toContain("<DifferenceTaxAmount>-504.00</DifferenceTaxAmount>");
        expect(isdocEurLifoFallback).not.toContain("<DifferenceTaxAmount>-546.00</DifferenceTaxAmount>");

        const pohodaHist10 = buildPohodaXml("12345678", [
          {
            ...r10Exportable,
            number: "FV-HIST-10",
            issueDate: "2024-06-15",
            duzp: "2024-06-15",
            dueDate: "2024-06-29",
            vatBreakdownJson: null,
            subtotalMinor: 100_000,
            vatTotalMinor: 10_000,
            totalMinor: 110_000,
            proformaDeductionMinor: 0,
            advanceDeductions: [],
            items: [
              {
                description: "Oprava historické 10% sazby",
                quantityMilli: 1000,
                unit: "ks",
                unitPriceMinor: 100_000,
                priceType: "without_vat",
                vatRate: 10,
                taxCategory: "standard",
                subtotalMinor: 100_000,
                vatMinor: 10_000,
                totalMinor: 110_000,
              },
            ],
          },
        ]);
        expect(pohodaHist10).toContain("<inv:rateVAT>historyLow</inv:rateVAT>");
        expect(pohodaHist10).toContain("<inv:percentVAT>10</inv:percentVAT>");
        expect(pohodaHist10).not.toContain("historyThird");
        expect(pohodaHist10).toContain("<typ:priceLow>1000.00</typ:priceLow>");
        expect(pohodaHist10).toContain("<typ:priceLowVAT>100.00</typ:priceLowVAT>");

        // 20. Round 13 regrese:
        // 20a. Přerušený a opakovaný import nesmí zdvojit platby (1000 Kč hlavička, 600 + 400 Kč úhrady)
        const r13CrashBundle = manymiImportBundleSchema.parse({
          ...r12SplitBundle,
          invoices: [
            {
              externalId: "invoice:r13-crash",
              docType: "invoice",
              number: "FV-R13-CRASH",
              status: "issued",
              issueDate: "2026-05-01",
              duzp: "2026-05-01",
              dueDate: "2026-05-15",
              currency: "CZK",
              vatMode: "standard",
              customer: { name: "Klient Crash", street: "C 1", city: "Praha", zip: "11000" },
              subtotalMinor: 100_000,
              vatTotalMinor: 0,
              totalMinor: 100_000,
              paidMinor: 100_000,
              paidAt: "2026-05-05",
              items: [{ description: "Služba", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100_000, priceType: "without_vat", vatRate: 0, subtotalMinor: 100_000, vatMinor: 0, totalMinor: 100_000 }],
            },
          ],
          payments: [
            { externalId: "pay:r13-c1", direction: "in", amountMinor: 60_000, currency: "CZK", paidAt: "2026-05-02", method: "bank_transfer", variableSymbol: "1301", note: "Část 1", invoiceExternalId: "invoice:r13-crash" },
            { externalId: "pay:r13-c2", direction: "in", amountMinor: 40_000, currency: "CZK", paidAt: "2026-05-05", method: "bank_transfer", variableSymbol: "1301", note: "Část 2", invoiceExternalId: "invoice:r13-crash" },
          ],
        });
        // Simulujeme přerušení po zapsání faktury a první platby (600 Kč), než proběhl krok 7b-1
        await executeImportBundle({
          bundle: { ...r13CrashBundle, payments: [r13CrashBundle.payments[0]] },
          userId: importUserId,
          userEmail: "imp@test.cz",
          options: { targetMode: "existing_company", existingCompanyId: companyId },
        });
        const [crashMid] = await db
          .select()
          .from(invoices)
          .where(and(eq(invoices.companyId, companyId), eq(invoices.number, "FV-R13-CRASH")));
        await db
          .update(invoices)
          .set({ legacyPaidMinor: null, legacyPaidAt: null })
          .where(eq(invoices.id, crashMid.id));
        // Retry celého balíčku: musí skončit přesně na 100_000 Kč (legacy 0), nikoli 140_000 Kč!
        await executeImportBundle({
          bundle: r13CrashBundle,
          userId: importUserId,
          userEmail: "imp@test.cz",
          options: { targetMode: "existing_company", existingCompanyId: companyId },
        });
        const [crashAfter] = await db.select().from(invoices).where(eq(invoices.id, crashMid.id));
        expect(crashAfter.paidMinor).toBe(100_000);
        expect(crashAfter.legacyPaidMinor).toBe(0);

        // 20b. Smíšená záloha (importovaný legacy zůstatek 1210 Kč + historický DD, plus nová alokovaná platba 1210 Kč + DD)
        // musí projít jak konceptem, tak finálním vystavením vyúčtování bez 409!
        await executeImportBundle({
          bundle: manymiImportBundleSchema.parse({
            ...r12SplitBundle,
            invoices: [
              {
                externalId: "proforma:r13-mix",
                docType: "proforma",
                number: "ZF-R13-MIX",
                status: "issued",
                issueDate: "2026-05-01",
                duzp: "2026-05-01",
                dueDate: "2026-05-15",
                currency: "CZK",
                vatMode: "standard",
                customer: { name: "Klient Mix", street: "M 1", city: "Praha", zip: "11000" },
                subtotalMinor: 200_000,
                vatTotalMinor: 42_000,
                totalMinor: 242_000,
                paidMinor: 121_000,
                paidAt: "2026-05-02",
                items: [{ description: "Záloha Mix", quantityMilli: 1000, unit: "ks", unitPriceMinor: 200_000, priceType: "without_vat", vatRate: 21, subtotalMinor: 200_000, vatMinor: 42_000, totalMinor: 242_000 }],
              },
              {
                externalId: "tax_document:r13-mix-1",
                docType: "tax_document",
                number: "DD-R13-MIX1",
                status: "issued",
                issueDate: "2026-05-02",
                duzp: "2026-05-02",
                dueDate: "2026-05-02",
                currency: "CZK",
                vatMode: "standard",
                relatedExternalId: "proforma:r13-mix",
                customer: { name: "Klient Mix", street: "M 1", city: "Praha", zip: "11000" },
                subtotalMinor: 100_000,
                vatTotalMinor: 21_000,
                totalMinor: 121_000,
                paidMinor: 121_000,
                paidAt: "2026-05-02",
                items: [{ description: "DD legacy", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100_000, priceType: "without_vat", vatRate: 21, subtotalMinor: 100_000, vatMinor: 21_000, totalMinor: 121_000 }],
              },
            ],
            payments: [],
          }),
          userId: importUserId,
          userEmail: "imp@test.cz",
          options: { targetMode: "existing_company", existingCompanyId: companyId },
        });
        const [mixPf] = await db
          .select()
          .from(invoices)
          .where(and(eq(invoices.companyId, companyId), eq(invoices.number, "ZF-R13-MIX")));
        await db.transaction(async (tx) => {
          const l = await lockInvoice(tx, companyId, mixPf.id);
          await recordInvoicePayment(tx, {
            companyId,
            invoice: l!,
            allocMinor: 121_000,
            currency: "CZK",
            paidAt: "2026-05-05",
            method: "bank_transfer",
            variableSymbol: "1302",
            note: "Druhá záloha 1210",
          });
        });
        const mixTd2 = await issueAdvanceTaxDocument({ company, proformaId: mixPf.id });
        expect(mixTd2.id).toBeTruthy();
        const mixDraft = await createOrIssueDocument({
          company,
          action: "draft",
          docType: "invoice",
          relatedDocumentId: mixPf.id,
          customer: { name: "Klient Mix", street: "M 1", city: "Praha", zip: "11000" },
          issueDate: "2026-05-20",
          duzp: "2026-05-20",
          dueDate: "2026-06-03",
          paymentMethod: "bank_transfer",
          currency: "CZK",
          vatMode: "standard",
          items: [{ description: "Finální dodávka", quantityMilli: 1000, unit: "ks", unitPriceMinor: 250_000, vatRate: 21 }],
        });
        expect(mixDraft.status).toBe("draft");
        const [mixDraftRow] = await db.select().from(invoices).where(eq(invoices.id, mixDraft.id));
        const mixFinal = await updateOrIssueDraft({
          company,
          existing: mixDraftRow,
          action: "issue",
          issueDate: "2026-05-20",
          duzp: "2026-05-20",
          dueDate: "2026-06-03",
        });
        expect(mixFinal.status).toBe("issued");
        const [mixFinalRow] = await db.select().from(invoices).where(eq(invoices.id, mixFinal.id));
        expect(mixFinalRow.totalMinor).toBe(60_500);

        // 21. Round 14 regrese:
        // 21a. Odpojení platby z legacy faktury (`legacyPaidMinor === null`) nesmí zanechat falešný zůstatek
        const r14UnlinkBundle = manymiImportBundleSchema.parse({
          ...r12SplitBundle,
          invoices: [
            {
              externalId: "invoice:r14-legnull",
              docType: "invoice",
              number: "FV-R14-LEGNULL",
              status: "issued",
              issueDate: "2026-05-01",
              duzp: "2026-05-01",
              dueDate: "2026-05-15",
              currency: "CZK",
              vatMode: "standard",
              customer: { name: "Klient R14", street: "R 14", city: "Praha", zip: "11000" },
              subtotalMinor: 10_000,
              vatTotalMinor: 0,
              totalMinor: 10_000,
              paidMinor: 10_000,
              paidAt: "2026-05-02",
              items: [{ description: "Služba", quantityMilli: 1000, unit: "ks", unitPriceMinor: 10_000, priceType: "without_vat", vatRate: 0, subtotalMinor: 10_000, vatMinor: 0, totalMinor: 10_000 }],
            },
            {
              externalId: "sales_receipt:r14-cancelled",
              docType: "sales_receipt",
              number: "PR-R14-CANC",
              status: "issued",
              issueDate: "2026-05-01",
              duzp: "2026-05-01",
              dueDate: "2026-05-01",
              currency: "CZK",
              vatMode: "standard",
              customer: { name: "Klient Storno", street: "S 14", city: "Praha", zip: "11000" },
              subtotalMinor: 10_000,
              vatTotalMinor: 0,
              totalMinor: 10_000,
              paidMinor: 10_000,
              paidAt: "2026-05-01",
              items: [{ description: "Prodejka", quantityMilli: 1000, unit: "ks", unitPriceMinor: 10_000, priceType: "without_vat", vatRate: 0, subtotalMinor: 10_000, vatMinor: 0, totalMinor: 10_000 }],
            },
          ],
          payments: [
            { externalId: "pay:r14-u1", direction: "in", amountMinor: 10_000, currency: "CZK", paidAt: "2026-05-02", method: "bank_transfer", variableSymbol: "1401", note: "Úhrada R14", invoiceExternalId: "invoice:r14-legnull" },
          ],
        });
        await executeImportBundle({
          bundle: r14UnlinkBundle,
          userId: importUserId,
          userEmail: "imp@test.cz",
          options: { targetMode: "existing_company", existingCompanyId: companyId },
        });
        const [legNullInv] = await db
          .select()
          .from(invoices)
          .where(and(eq(invoices.companyId, companyId), eq(invoices.number, "FV-R14-LEGNULL")));
        // Simulujeme pre-v21 řádek s `legacyPaidMinor = null` a existující alokací 10_000
        await db.update(invoices).set({ legacyPaidMinor: null, legacyPaidAt: null }).where(eq(invoices.id, legNullInv.id));
        // Stornujeme prodejku PR-R14-CANC
        const [cancRec] = await db
          .select()
          .from(invoices)
          .where(and(eq(invoices.companyId, companyId), eq(invoices.number, "PR-R14-CANC")));
        await cancelIssuedDocument({ companyId, invoiceId: cancRec.id, reason: "Test storno R14", actorLabel: "test" });

        // Payments-only běh: (a) odpojí `pay:r14-u1` -> FV-R14-LEGNULL musí klesnout na 0 (legacyPaidMinor = 0!),
        // (b) pokusí se přidat platbu na stornovanou prodejku -> musí zůstat paidMinor = 0 + varování!
        const r14Rep = await executeImportBundle({
          bundle: {
            ...r14UnlinkBundle,
            invoices: [],
            payments: [
              { externalId: "pay:r14-u1", direction: "in", amountMinor: 10_000, currency: "CZK", paidAt: "2026-05-02", method: "bank_transfer", variableSymbol: "1401", note: "Odpojeno", invoiceExternalId: null },
              { externalId: "pay:r14-to-canc", direction: "in", amountMinor: 10_000, currency: "CZK", paidAt: "2026-05-03", method: "cash", variableSymbol: "1402", note: "Platba na storno", invoiceExternalId: "sales_receipt:r14-cancelled" },
            ],
          },
          userId: importUserId,
          userEmail: "imp@test.cz",
          options: { targetMode: "existing_company", existingCompanyId: companyId, importInvoices: false, importPayments: true },
        });
        const [legNullAfter] = await db.select().from(invoices).where(eq(invoices.id, legNullInv.id));
        expect(legNullAfter.paidMinor).toBe(0);
        expect(legNullAfter.legacyPaidMinor).toBe(0);
        const [cancRecAfter] = await db.select().from(invoices).where(eq(invoices.id, cancRec.id));
        expect(cancRecAfter.paidMinor).toBe(0);
        expect(r14Rep.warnings.some((w) => w.includes("PR-R14-CANC"))).toBe(true);

        // 22. Round 15 DB regrese:
        // (a) cizoměnová platba (CZK na EUR fakturu) i platba na koncept zůstanou nealokované + varování,
        // (b) oprava data platby (May 1 -> May 2) při re-importu uvolní Step 7b-2 `date_mismatch` a naváže DD,
        // (c) koncept faktury s nedostupným ČNB kurzem pro neexistující měnu nesmí tiše uložit `source = "manual"`, `rate = "1"`.
        const r15Bundle = manymiImportBundleSchema.parse({
          exportedAt: now,
          company: { name: "R15 Import s.r.o.", ico: "99887766" },
          invoices: [
            {
              externalId: "invoice:r15-eur",
              docType: "invoice",
              number: "FV-R15-EUR",
              status: "issued",
              issueDate: "2026-05-01",
              duzp: "2026-05-01",
              dueDate: "2026-05-15",
              currency: "EUR",
              exchangeRate: "25.00",
              exchangeRateAmount: 1,
              exchangeRateMilli: 25_000,
              vatMode: "standard",
              customer: { name: "Klient EUR", street: "E 1", city: "Praha", zip: "11000" },
              subtotalMinor: 10_000,
              vatTotalMinor: 0,
              totalMinor: 10_000,
              paidMinor: 0,
              items: [{ description: "Služba EUR", quantityMilli: 1000, unit: "ks", unitPriceMinor: 10_000, priceType: "without_vat", vatRate: 0, subtotalMinor: 10_000, vatMinor: 0, totalMinor: 10_000 }],
            },
            {
              externalId: "invoice:r15-draft",
              docType: "invoice",
              number: "FV-R15-DRAFT",
              status: "draft",
              issueDate: "2026-05-01",
              duzp: "2026-05-01",
              dueDate: "2026-05-15",
              currency: "CZK",
              vatMode: "standard",
              customer: { name: "Klient Koncept", street: "K 1", city: "Praha", zip: "11000" },
              subtotalMinor: 10_000,
              vatTotalMinor: 0,
              totalMinor: 10_000,
              paidMinor: 0,
              items: [{ description: "Koncept", quantityMilli: 1000, unit: "ks", unitPriceMinor: 10_000, priceType: "without_vat", vatRate: 0, subtotalMinor: 10_000, vatMinor: 0, totalMinor: 10_000 }],
            },
            {
              externalId: "proforma:r15-datefix",
              docType: "proforma",
              number: "Z-R15-DATEFIX",
              status: "issued",
              issueDate: "2026-05-01",
              duzp: "2026-05-01",
              dueDate: "2026-05-15",
              currency: "CZK",
              vatMode: "standard",
              customer: { name: "Klient DateFix", street: "D 1", city: "Praha", zip: "11000" },
              subtotalMinor: 100_000,
              vatTotalMinor: 21_000,
              totalMinor: 121_000,
              paidMinor: 121_000,
              paidAt: "2026-05-01",
              items: [{ description: "Záloha", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100_000, priceType: "without_vat", vatRate: 21, subtotalMinor: 100_000, vatMinor: 21_000, totalMinor: 121_000 }],
            },
            {
              externalId: "tax_document:r15-datefix",
              docType: "tax_document",
              number: "DD-R15-DATEFIX",
              status: "issued",
              issueDate: "2026-05-02",
              duzp: "2026-05-02",
              dueDate: "2026-05-02",
              currency: "CZK",
              vatMode: "standard",
              relatedExternalId: "proforma:r15-datefix",
              sourcePaymentExternalId: "pay:r15-datefix",
              customer: { name: "Klient DateFix", street: "D 1", city: "Praha", zip: "11000" },
              subtotalMinor: 100_000,
              vatTotalMinor: 21_000,
              totalMinor: 121_000,
              paidMinor: 121_000,
              paidAt: "2026-05-02",
              items: [{ description: "DD k záloze", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100_000, priceType: "without_vat", vatRate: 21, subtotalMinor: 100_000, vatMinor: 21_000, totalMinor: 121_000 }],
            },
          ],
          payments: [
            { externalId: "pay:r15-cross-cur", direction: "in", amountMinor: 10_000, currency: "CZK", paidAt: "2026-05-02", method: "bank_transfer", variableSymbol: "1501", note: "CZK na EUR", invoiceExternalId: "invoice:r15-eur" },
            { externalId: "pay:r15-on-draft", direction: "in", amountMinor: 10_000, currency: "CZK", paidAt: "2026-05-02", method: "bank_transfer", variableSymbol: "1502", note: "Na koncept", invoiceExternalId: "invoice:r15-draft" },
            // Poprvé má platba špatné datum 2026-05-01 (vs DD DUZP 2026-05-02) -> Step 7b-2 hlásí date_mismatch
            { externalId: "pay:r15-datefix", direction: "in", amountMinor: 121_000, currency: "CZK", paidAt: "2026-05-01", method: "bank_transfer", variableSymbol: "1503", note: "Záloha", invoiceExternalId: "proforma:r15-datefix" },
          ],
        });
        const r15Rep1 = await executeImportBundle({
          bundle: r15Bundle,
          userId: importUserId,
          userEmail: "imp@test.cz",
          options: { targetMode: "existing_company", existingCompanyId: companyId },
        });
        const [r15EurInv] = await db.select().from(invoices).where(and(eq(invoices.companyId, companyId), eq(invoices.number, "FV-R15-EUR")));
        const [r15DraftInv] = await db.select().from(invoices).where(and(eq(invoices.companyId, companyId), eq(invoices.number, "FV-R15-DRAFT")));
        const [r15Td1] = await db.select().from(invoices).where(and(eq(invoices.companyId, companyId), eq(invoices.number, "DD-R15-DATEFIX")));
        expect(r15EurInv.paidMinor).toBe(0);
        expect(r15DraftInv.paidMinor).toBe(0);
        expect(r15Rep1.warnings.some((w) => w.includes("FV-R15-EUR") && w.includes("nesoulad měny"))).toBe(true);
        expect(r15Rep1.warnings.some((w) => w.includes("FV-R15-DRAFT") && w.includes("konceptu"))).toBe(true);
        expect(r15Td1.sourcePaymentId).toBeNull();

        // Re-import s opraveným datem platby 2026-05-02 -> aktualizuje `payments.paidAt` a v kroku 7b-2 naváže DD!
        await executeImportBundle({
          bundle: {
            ...r15Bundle,
            payments: r15Bundle.payments.map((p) =>
              p.externalId === "pay:r15-datefix" ? { ...p, paidAt: "2026-05-02" } : p,
            ),
          },
          userId: importUserId,
          userEmail: "imp@test.cz",
          options: { targetMode: "existing_company", existingCompanyId: companyId },
        });
        const [r15Td2] = await db.select().from(invoices).where(and(eq(invoices.companyId, companyId), eq(invoices.number, "DD-R15-DATEFIX")));
        const [r15Pf2] = await db.select().from(invoices).where(and(eq(invoices.companyId, companyId), eq(invoices.number, "Z-R15-DATEFIX")));
        expect(r15Td2.sourcePaymentId).toBe(deterministicImportUuid(companyId, "payment", "pay:r15-datefix"));
        expect(r15Pf2.paidAt?.slice(0, 10)).toBe("2026-05-02");

        // Po navázání na DD už nesmí další re-import změnit datum platby zpět!
        const r15Rep3 = await executeImportBundle({
          bundle: {
            ...r15Bundle,
            payments: [
              { externalId: "pay:r15-datefix", direction: "in", amountMinor: 121_000, currency: "CZK", paidAt: "2026-05-09", method: "bank_transfer", variableSymbol: "1503", note: "Pokus o přepis", invoiceExternalId: "proforma:r15-datefix" },
            ],
          },
          userId: importUserId,
          userEmail: "imp@test.cz",
          options: { targetMode: "existing_company", existingCompanyId: companyId, importInvoices: false, importPayments: true },
        });
        expect(r15Rep3.warnings.some((w) => w.includes("pay:r15-datefix") && w.includes("chráněno"))).toBe(true);
        const [r15Pf3] = await db.select().from(invoices).where(and(eq(invoices.companyId, companyId), eq(invoices.number, "Z-R15-DATEFIX")));
        expect(r15Pf3.paidAt?.slice(0, 10)).toBe("2026-05-02");

        // Koncept v neznámé cizí měně bez manuálního kurzu nesmí uložit placeholder `1` jako `manual`!
        const draftMissingFx = await createOrIssueDocument({
          company,
          action: "draft",
          docType: "invoice",
          customer: { name: "Klient FX Draft", street: "F 1", city: "Praha", zip: "11000" },
          issueDate: "2026-05-01",
          duzp: "2026-05-01",
          dueDate: "2026-05-15",
          paymentMethod: "bank_transfer",
          currency: "ZZZ",
          exchangeRate: "1",
          exchangeRateAmount: 1,
          exchangeRateSource: "cnb",
          vatMode: "standard",
          items: [{ description: "Služba ZZZ", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100_000, vatRate: 21 }],
        });
        const [draftFxRow] = await db.select().from(invoices).where(eq(invoices.id, draftMissingFx.id));
        expect(draftFxRow.exchangeRateSource).not.toBe("manual");
        expect(draftFxRow.exchangeRate).toBe("0");

        // 23. Round 16 DB regrese:
        // (a) neověřený cizoměnový doklad -> dobropis nesmí vyrobit falešný 1:1 "inherited" kurz a vystavení bez ručního kurzu vrátí 409!
        const unratedEurId = crypto.randomUUID();
        await db.insert(invoices).values({
          id: unratedEurId,
          companyId,
          docType: "invoice",
          number: "FV-R16-UNRATED",
          status: "issued",
          quoteStatus: "open",
          description: "Starší EUR bez kurzu",
          issueDate: "2026-05-01",
          duzp: "2026-05-01",
          dueDate: "2026-05-15",
          paymentMethod: "bank_transfer",
          variableSymbol: "16001",
          constantSymbol: "0308",
          currency: "EUR",
          exchangeRate: "1",
          exchangeRateAmount: 1,
          exchangeRateMilli: 1000,
          exchangeRateSource: "cnb",
          vatMode: "standard",
          vatRegime: "domestic",
          supplierSnapshotJson: JSON.stringify({ name: "Test s.r.o.", ico: "12345678", dic: "CZ12345678", street: "A", city: "Praha", zip: "11000" }),
          customerSnapshotJson: JSON.stringify({ name: "Klient EUR", ico: "", dic: "", street: "B", city: "Praha", zip: "11000" }),
          bankSnapshotJson: JSON.stringify({ accountNumber: "", iban: "", swift: "" }),
          subtotalMinor: 10_000,
          vatTotalMinor: 2_100,
          totalMinor: 12_100,
          subtotalCzkMinor: 0,
          vatTotalCzkMinor: 0,
          totalCzkMinor: 0,
          paidMinor: 0,
          legacyPaidMinor: 0,
          createdAt: now,
          updatedAt: now,
        });
        await db.insert(invoiceItems).values({
          id: crypto.randomUUID(),
          invoiceId: unratedEurId,
          position: 0,
          description: "Služba EUR",
          quantityMilli: 1000,
          unit: "ks",
          unitPriceMinor: 10_000,
          vatRate: 21,
          subtotalMinor: 10_000,
          vatMinor: 2_100,
          totalMinor: 12_100,
        });
        const corrDraft = await createCorrectiveDocumentDraft({
          company,
          sourceInvoiceId: unratedEurId,
          docType: "credit_note",
          reason: "Test R16",
          actorLabel: "test",
        });
        const [corrDraftRow] = await db.select().from(invoices).where(eq(invoices.id, corrDraft.id));
        expect(corrDraftRow.exchangeRateSource).not.toBe("inherited");
        await expect(
          updateOrIssueDraft({
            company,
            existing: corrDraftRow,
            action: "issue",
            actorLabel: "test",
          }),
        ).rejects.toMatchObject({ status: 409 });

        // (b) Opakovaný import existující USD platby s opravenou měnou EUR na EUR fakturu aktualizuje i `payments.currency`!
        const r16CurBundle = manymiImportBundleSchema.parse({
          exportedAt: now,
          company: { name: "R16 Import s.r.o.", ico: "99887766" },
          invoices: [
            {
              externalId: "invoice:r16-eur-pay",
              docType: "invoice",
              number: "FV-R16-EURPAY",
              status: "issued",
              issueDate: "2026-05-01",
              duzp: "2026-05-01",
              dueDate: "2026-05-15",
              currency: "EUR",
              exchangeRate: "25.00",
              exchangeRateAmount: 1,
              exchangeRateMilli: 25_000,
              vatMode: "standard",
              customer: { name: "Klient EUR Pay", street: "E 16", city: "Praha", zip: "11000" },
              subtotalMinor: 10_000,
              vatTotalMinor: 0,
              totalMinor: 10_000,
              paidMinor: 0,
              items: [{ description: "EUR", quantityMilli: 1000, unit: "ks", unitPriceMinor: 10_000, priceType: "without_vat", vatRate: 0, subtotalMinor: 10_000, vatMinor: 0, totalMinor: 10_000 }],
            },
          ],
          payments: [
            { externalId: "pay:r16-cur-retry", direction: "in", amountMinor: 10_000, currency: "USD", paidAt: "2026-05-02", method: "bank_transfer", variableSymbol: "1602", note: "Špatná měna", invoiceExternalId: "invoice:r16-eur-pay" },
          ],
          cashRegisters: [{ externalId: "cr:r16", name: "Pokladna R16", currency: "CZK", initialBalanceMinor: 0, isDefault: true }],
          cashVouchers: [
            {
              externalId: "vch:r16-backfill",
              cashRegisterExternalId: "cr:r16",
              number: "PPD-R16-BF",
              direction: "in",
              amountMinor: 22_100,
              subtotalMinor: 0,
              vatMinor: 0,
              vatRate: 0,
              currency: "CZK",
              issuedAt: "2026-05-10",
              counterpartyName: "Klient VCH",
              description: "Starší pokladní doklad",
            },
          ],
        });
        await executeImportBundle({
          bundle: r16CurBundle,
          userId: importUserId,
          userEmail: "imp@test.cz",
          options: { targetMode: "existing_company", existingCompanyId: companyId },
        });
        // Retry s opravenou měnou EUR + doplněnými položkami/DPH pokladního dokladu!
        await executeImportBundle({
          bundle: {
            ...r16CurBundle,
            payments: [
              { ...r16CurBundle.payments[0], currency: "EUR" },
            ],
            cashVouchers: [
              {
                ...r16CurBundle.cashVouchers[0],
                subtotalMinor: 20_000,
                vatMinor: 2_100,
                vatRate: 21,
                items: [
                  { description: "0%", vatRate: 0, subtotalMinor: 10_000, vatMinor: 0, totalMinor: 10_000 },
                  { description: "21%", vatRate: 21, subtotalMinor: 10_000, vatMinor: 2_100, totalMinor: 12_100 },
                ],
              },
            ],
          },
          userId: importUserId,
          userEmail: "imp@test.cz",
          options: { targetMode: "existing_company", existingCompanyId: companyId },
        });
        const retryPayId = deterministicImportUuid(companyId, "payment", "pay:r16-cur-retry");
        const [retryPayRow] = await db.select().from(payments).where(eq(payments.id, retryPayId));
        expect(retryPayRow.currency).toBe("EUR");
        const [r16EurPayInv] = await db.select().from(invoices).where(and(eq(invoices.companyId, companyId), eq(invoices.number, "FV-R16-EURPAY")));
        expect(r16EurPayInv.paidMinor).toBe(10_000);
        const [r16VchRow] = await db.select().from(cashVouchers).where(and(eq(cashVouchers.companyId, companyId), eq(cashVouchers.number, "PPD-R16-BF")));
        expect(r16VchRow.vatRate).toBe(21);
        expect(r16VchRow.vatMinor).toBe(2_100);
        expect(r16VchRow.itemsJson).toContain("10000");

        // (c) Round 18 regrese:
        // 1. Atomický import dobropisu zachová záporný `paidMinor`, odmítnutá platba po DUZP neztratí zůstatek zálohy,
        //    importované `targetTaxRate` se promítne do zmrazeného `vatBreakdownJson` a Step 10 opraví i subtotal/vat!
        const r18Bundle = manymiImportBundleSchema.parse({
          exportedAt: now,
          company: { name: "R18 Import s.r.o.", ico: "99887766" },
          invoices: [
            {
              externalId: "credit:r18-neg",
              docType: "credit_note",
              number: "DOB-R18-NEG",
              status: "issued",
              issueDate: "2026-05-05",
              duzp: "2026-05-05",
              dueDate: "2026-05-19",
              currency: "CZK",
              vatMode: "standard",
              customer: { name: "Klient Dobropis", street: "D 1", city: "Praha", zip: "11000" },
              subtotalMinor: -10_000,
              vatTotalMinor: -2_100,
              totalMinor: -12_100,
              paidMinor: -6_000,
              paidAt: "2026-05-06",
              items: [{ description: "Vratka", quantityMilli: 1000, unit: "ks", unitPriceMinor: -10_000, priceType: "without_vat", vatRate: 21, subtotalMinor: -10_000, vatMinor: -2_100, totalMinor: -12_100 }],
            },
            {
              externalId: "proforma:r18-latepay",
              docType: "proforma",
              number: "ZF-R18-LATE",
              status: "issued",
              issueDate: "2026-04-01",
              duzp: "2026-04-01",
              dueDate: "2026-04-15",
              currency: "CZK",
              vatMode: "standard",
              customer: { name: "Klient LatePay", street: "L 1", city: "Praha", zip: "11000" },
              subtotalMinor: 10_000,
              vatTotalMinor: 0,
              totalMinor: 10_000,
              paidMinor: 10_000,
              paidAt: "2026-04-05",
              items: [{ description: "Záloha", quantityMilli: 1000, unit: "ks", unitPriceMinor: 10_000, priceType: "without_vat", vatRate: 0, subtotalMinor: 10_000, vatMinor: 0, totalMinor: 10_000 }],
            },
            {
              externalId: "invoice:r18-settle-late",
              docType: "invoice",
              number: "FV-R18-LATE",
              status: "issued",
              issueDate: "2026-04-10",
              duzp: "2026-04-10",
              dueDate: "2026-04-24",
              currency: "CZK",
              vatMode: "standard",
              relatedExternalId: "proforma:r18-latepay",
              customer: { name: "Klient LatePay", street: "L 1", city: "Praha", zip: "11000" },
              subtotalMinor: 10_000,
              vatTotalMinor: 0,
              totalMinor: 10_000,
              paidMinor: 0,
              items: [{ description: "Vyúčtování", quantityMilli: 1000, unit: "ks", unitPriceMinor: 10_000, priceType: "without_vat", vatRate: 0, subtotalMinor: 10_000, vatMinor: 0, totalMinor: 10_000 }],
            },
            {
              externalId: "invoice:r18-target",
              docType: "invoice",
              number: "FV-R18-TARGET",
              status: "issued",
              issueDate: "2024-02-10",
              duzp: "2024-02-10",
              dueDate: "2024-02-24",
              currency: "CZK",
              vatMode: "standard",
              proformaDeductionMinor: 11_000,
              customer: { name: "Klient Kniha", street: "K 1", city: "Praha", zip: "11000" },
              subtotalMinor: 20_000,
              vatTotalMinor: 1_200,
              totalMinor: 11_200,
              paidMinor: 0,
              advanceDeductions: [
                {
                  sourceNumber: "DD-2023-BOOK",
                  sourceDate: "2023-12-10",
                  taxRate: 10,
                  targetTaxRate: 0,
                  baseMinor: 10_000,
                  vatMinor: 1_000,
                  totalMinor: 11_000,
                  wasTaxed: true,
                },
              ],
              items: [
                { description: "Zboží 12%", quantityMilli: 1000, unit: "ks", unitPriceMinor: 10_000, priceType: "without_vat", vatRate: 12, subtotalMinor: 10_000, vatMinor: 1_200, totalMinor: 11_200 },
                { description: "Kniha 0%", quantityMilli: 1000, unit: "ks", unitPriceMinor: 10_000, priceType: "without_vat", vatRate: 0, subtotalMinor: 10_000, vatMinor: 0, totalMinor: 10_000 },
              ],
            },
          ],
          payments: [
            { externalId: "pay:r18-cn-part", direction: "out", amountMinor: 4_000, currency: "CZK", paidAt: "2026-05-06", method: "bank_transfer", variableSymbol: "1801", note: "Částečná vratka", invoiceExternalId: "credit:r18-neg" },
            { externalId: "pay:r18-pf-late", direction: "in", amountMinor: 10_000, currency: "CZK", paidAt: "2026-04-12", method: "bank_transfer", variableSymbol: "1802", note: "Pozdní platba po DUZP", invoiceExternalId: "proforma:r18-latepay" },
          ],
          cashRegisters: [{ externalId: "cr:r16", name: "Pokladna R16", currency: "CZK", initialBalanceMinor: 0, isDefault: true }],
          cashVouchers: [
            {
              externalId: "vch:r18-gross-bf",
              cashRegisterExternalId: "cr:r16",
              number: "PPD-R18-BF",
              direction: "in",
              amountMinor: 12_100,
              subtotalMinor: 12_100,
              vatMinor: 0,
              vatRate: 0,
              currency: "CZK",
              issuedAt: "2026-05-10",
              counterpartyName: "Klient GrossBF",
              description: "Původně bez DPH",
            },
          ],
        });
        await executeImportBundle({
          bundle: r18Bundle,
          userId: importUserId,
          userEmail: "imp@test.cz",
          options: { targetMode: "existing_company", existingCompanyId: companyId },
        });
        const [r18Credit] = await db.select().from(invoices).where(and(eq(invoices.companyId, companyId), eq(invoices.number, "DOB-R18-NEG")));
        expect(r18Credit.paidMinor).toBe(-6_000);
        expect(r18Credit.legacyPaidMinor).toBe(2_000);

        const [r18LatePf] = await db.select().from(invoices).where(and(eq(invoices.companyId, companyId), eq(invoices.number, "ZF-R18-LATE")));
        expect(r18LatePf.paidMinor).toBe(10_000);
        expect(r18LatePf.legacyPaidMinor).toBe(10_000);

        const [r18TargetInv] = await db.select().from(invoices).where(and(eq(invoices.companyId, companyId), eq(invoices.number, "FV-R18-TARGET")));
        expect(r18TargetInv.vatTotalMinor).toBe(1_200);
        expect(r18TargetInv.vatBreakdownJson).toBeTruthy();
        const r18Snap = JSON.parse(r18TargetInv.vatBreakdownJson!);
        expect(r18Snap.vatBreakdown.find((b: { rate: number }) => b.rate === 12)?.differenceVatMinor).toBe(1_200);

        // Step 10 re-import doplní nejen `vatRate`, ale i `subtotalMinor` a `vatMinor` u řádku se `subtotal === amount`
        await executeImportBundle({
          bundle: {
            ...r18Bundle,
            cashVouchers: [
              {
                ...r18Bundle.cashVouchers[0],
                subtotalMinor: 10_000,
                vatMinor: 2_100,
                vatRate: 21,
              },
            ],
          },
          userId: importUserId,
          userEmail: "imp@test.cz",
          options: { targetMode: "existing_company", existingCompanyId: companyId },
        });
        const [r18Vch] = await db.select().from(cashVouchers).where(and(eq(cashVouchers.companyId, companyId), eq(cashVouchers.number, "PPD-R18-BF")));
        expect(r18Vch.vatRate).toBe(21);
        expect(r18Vch.subtotalMinor).toBe(10_000);
        expect(r18Vch.vatMinor).toBe(2_100);

        // 2. Přímé vystavení vyúčtování (`createOrIssueDocument`) i koncept -> vystavení (`updateOrIssueDraft`)
        //    s 2023 21% zálohou na smíšené 21 % + 12 % faktuře v roce 2024 (§ 37a konsolidace 21 % -> 12 %):
        //    bez `advanceDeductionTargets` vrací 400, s `advanceDeductionTargets` uloží `targetTaxRate = 12` a projde!
        const r18Pf = await createOrIssueDocument({
          company,
          action: "issue",
          docType: "proforma",
          customer: { name: "Klient 37a", ico: "11223344", dic: "CZ11223344", vatPayer: true, street: "S 1", city: "Praha", zip: "11000", country: "Česká republika" },
          issueDate: "2023-12-01",
          duzp: "2023-12-01",
          dueDate: "2023-12-15",
          paymentMethod: "bank_transfer",
          currency: "CZK",
          vatMode: "standard",
          vatRegime: "domestic",
          items: [{ description: "Záloha 2023", quantityMilli: 1000, unit: "ks", unitPriceMinor: 10_000, vatRate: 21 }],
        });
        const [r18PfRow] = await db.select().from(invoices).where(eq(invoices.id, r18Pf.id));
        const r18PfPay = await db.transaction(async (tx) =>
          recordInvoicePayment(tx, {
            companyId,
            invoice: r18PfRow!,
            allocMinor: 12_100,
            currency: "CZK",
            paidAt: "2023-12-05",
            method: "bank_transfer",
            variableSymbol: r18PfRow!.variableSymbol,
            note: "Úhrada zálohy 2023",
          }),
        );
        const r18Td = await createOrIssueDocument({
          company,
          action: "issue",
          docType: "tax_document",
          relatedDocumentId: r18Pf.id,
          sourcePaymentId: r18PfPay.paymentId,
          customer: { name: "Klient 37a", ico: "11223344", dic: "CZ11223344", vatPayer: true, street: "S 1", city: "Praha", zip: "11000", country: "Česká republika" },
          issueDate: "2023-12-05",
          duzp: "2023-12-05",
          dueDate: "2023-12-05",
          paymentMethod: "bank_transfer",
          currency: "CZK",
          vatMode: "standard",
          vatRegime: "domestic",
          items: [{ description: "Zdaněná záloha 21 %", quantityMilli: 1000, unit: "ks", unitPriceMinor: 10_000, vatRate: 21 }],
        });
        await expect(
          createOrIssueDocument({
            company,
            action: "issue",
            docType: "invoice",
            relatedDocumentId: r18Pf.id,
            customer: { name: "Klient 37a", ico: "11223344", dic: "CZ11223344", vatPayer: true, street: "S 1", city: "Praha", zip: "11000", country: "Česká republika" },
            issueDate: "2024-02-01",
            duzp: "2024-02-01",
            dueDate: "2024-02-15",
            paymentMethod: "bank_transfer",
            currency: "CZK",
            vatMode: "standard",
            vatRegime: "domestic",
            items: [
              { description: "Služba 21%", quantityMilli: 1000, unit: "ks", unitPriceMinor: 10_000, vatRate: 21 },
              { description: "Doprava 12%", quantityMilli: 1000, unit: "ks", unitPriceMinor: 10_000, vatRate: 12 },
            ],
          }),
        ).rejects.toMatchObject({ status: 400 });

        // Uložení konceptu s `advanceDeductionTargets`, následné vystavení bez opakovaného poslání cílů zachová `targetTaxRate = 12`!
        const r18Draft = await createOrIssueDocument({
          company,
          action: "draft",
          docType: "invoice",
          relatedDocumentId: r18Pf.id,
          customer: { name: "Klient 37a", ico: "11223344", dic: "CZ11223344", vatPayer: true, street: "S 1", city: "Praha", zip: "11000", country: "Česká republika" },
          issueDate: "2024-02-01",
          duzp: "2024-02-01",
          dueDate: "2024-02-15",
          paymentMethod: "bank_transfer",
          currency: "CZK",
          vatMode: "standard",
          vatRegime: "domestic",
          items: [
            { description: "Služba 21%", quantityMilli: 1000, unit: "ks", unitPriceMinor: 10_000, vatRate: 21 },
            { description: "Doprava 12%", quantityMilli: 1000, unit: "ks", unitPriceMinor: 10_000, vatRate: 12 },
          ],
        });
        const [r18DraftRow] = await db.select().from(invoices).where(eq(invoices.id, r18Draft.id));
        await updateOrIssueDraft({
          company,
          existing: r18DraftRow,
          action: "update",
          advanceDeductionTargets: [{ sourceTaxDocumentId: r18Td.id, taxRate: 21, targetTaxRate: 12 }],
        });
        const [r18DraftAfterSave] = await db.select().from(invoices).where(eq(invoices.id, r18Draft.id));
        const r18Issued = await updateOrIssueDraft({
          company,
          existing: r18DraftAfterSave,
          action: "issue",
        });
        expect(r18Issued.status).toBe("issued");
        const [r18IssuedRow] = await db.select().from(invoices).where(eq(invoices.id, r18Draft.id));
        // 100 Kč @ 21 % zůstává plně zdaněno (+21 Kč DPH), 100 Kč @ 12 % je plně pokryto zálohou 100 Kč (0 Kč DPH) -> 21 Kč DPH!
        expect(r18IssuedRow.vatTotalMinor).toBe(2_100);
        const r18IssuedDeds = await db
          .select()
          .from(invoiceAdvanceDeductions)
          .where(and(eq(invoiceAdvanceDeductions.companyId, companyId), eq(invoiceAdvanceDeductions.invoiceId, r18Draft.id)));
        expect(r18IssuedDeds[0]?.targetTaxRate).toBe(12);

        // (d) Round 19 regrese:
        // 1. 2fázový import (`importPayments: false` -> lokální úhrada 600 Kč -> 2. fáze importu plateb 400 Kč)
        //    nesmí zdvojit úhradu na 1 400 Kč, ale zachovat přesně 1 000 Kč (`legacyPaidMinor = 0`, `pendingImportPaidMinor = 0`).
        const r19TwoPhaseBundle = manymiImportBundleSchema.parse({
          exportedAt: now,
          company: { name: "R19 Import s.r.o.", ico: "99887766" },
          invoices: [
            {
              externalId: "invoice:r19-2phase",
              docType: "invoice",
              number: "FV-R19-2PH",
              status: "issued",
              issueDate: "2026-06-01",
              duzp: "2026-06-01",
              dueDate: "2026-06-15",
              currency: "CZK",
              vatMode: "standard",
              customer: { name: "Klient 2Phase", street: "P 1", city: "Praha", zip: "11000" },
              subtotalMinor: 100_000,
              vatTotalMinor: 0,
              totalMinor: 100_000,
              paidMinor: 40_000,
              paidAt: "2026-06-02",
              items: [{ description: "Služba", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100_000, priceType: "without_vat", vatRate: 0, subtotalMinor: 100_000, vatMinor: 0, totalMinor: 100_000 }],
            },
            {
              externalId: "proforma:r19-prev",
              docType: "proforma",
              number: "ZF-R19-PREV",
              status: "issued",
              issueDate: "2026-06-01",
              duzp: "2026-06-01",
              dueDate: "2026-06-15",
              currency: "CZK",
              vatMode: "standard",
              customer: { name: "Klient PrevPf", street: "P 2", city: "Praha", zip: "11000" },
              subtotalMinor: 50_000,
              vatTotalMinor: 0,
              totalMinor: 50_000,
              paidMinor: 50_000,
              paidAt: "2026-06-02",
              items: [{ description: "Záloha", quantityMilli: 1000, unit: "ks", unitPriceMinor: 50_000, priceType: "without_vat", vatRate: 0, subtotalMinor: 50_000, vatMinor: 0, totalMinor: 50_000 }],
            },
          ],
          payments: [
            { externalId: "pay:r19-2phase-hist", direction: "in", amountMinor: 40_000, currency: "CZK", paidAt: "2026-06-02", method: "bank_transfer", variableSymbol: "1901", note: "Historická úhrada 400 Kč", invoiceExternalId: "invoice:r19-2phase" },
          ],
        });
        await executeImportBundle({
          bundle: r19TwoPhaseBundle,
          userId: importUserId,
          userEmail: "imp@test.cz",
          options: { targetMode: "existing_company", existingCompanyId: companyId, importPayments: false },
        });
        const [r19InvAfterP1] = await db.select().from(invoices).where(and(eq(invoices.companyId, companyId), eq(invoices.number, "FV-R19-2PH")));
        expect(r19InvAfterP1.paidMinor).toBe(40_000);
        expect(r19InvAfterP1.pendingImportPaidMinor).toBe(40_000);

        // Lokální platba zbylých 600 Kč mezi fází 1 a fází 2
        await db.transaction(async (tx) =>
          recordInvoicePayment(tx, {
            companyId,
            invoice: r19InvAfterP1,
            allocMinor: 60_000,
            currency: "CZK",
            paidAt: "2026-06-05",
            method: "bank_transfer",
            variableSymbol: r19InvAfterP1.variableSymbol,
            note: "Lokální doplatek 600 Kč",
          }),
        );
        // Fáze 2: import historické platby 400 Kč (a opakovaný idempotentní běh)
        await executeImportBundle({
          bundle: r19TwoPhaseBundle,
          userId: importUserId,
          userEmail: "imp@test.cz",
          options: { targetMode: "existing_company", existingCompanyId: companyId, importInvoices: false, importPayments: true },
        });
        await executeImportBundle({
          bundle: r19TwoPhaseBundle,
          userId: importUserId,
          userEmail: "imp@test.cz",
          options: { targetMode: "existing_company", existingCompanyId: companyId, importInvoices: false, importPayments: true },
        });
        const [r19InvAfterP2] = await db.select().from(invoices).where(and(eq(invoices.companyId, companyId), eq(invoices.number, "FV-R19-2PH")));
        expect(r19InvAfterP2.paidMinor).toBe(100_000);
        expect(r19InvAfterP2.legacyPaidMinor).toBe(0);
        expect(r19InvAfterP2.pendingImportPaidMinor).toBe(0);

        // 2. Vyúčtovací balíček bez zdrojové zálohy (`proforma:r19-prev` byla importována dříve)
        //    musí navázat `relatedDocumentId` na existující zálohu, přepnout ji do `converted` a zablokovat druhé vyúčtování!
        const r19SettleOnlyBundle = manymiImportBundleSchema.parse({
          exportedAt: now,
          company: { name: "R19 Import s.r.o.", ico: "99887766" },
          invoices: [
            {
              externalId: "invoice:r19-settle-only",
              docType: "invoice",
              number: "FV-R19-SET1",
              status: "issued",
              issueDate: "2026-06-10",
              duzp: "2026-06-10",
              dueDate: "2026-06-24",
              currency: "CZK",
              vatMode: "standard",
              relatedExternalId: "proforma:r19-prev",
              customer: { name: "Klient PrevPf", street: "P 2", city: "Praha", zip: "11000" },
              subtotalMinor: 50_000,
              vatTotalMinor: 0,
              totalMinor: 50_000,
              paidMinor: 0,
              items: [{ description: "Vyúčtování", quantityMilli: 1000, unit: "ks", unitPriceMinor: 50_000, priceType: "without_vat", vatRate: 0, subtotalMinor: 50_000, vatMinor: 0, totalMinor: 50_000 }],
            },
          ],
          payments: [],
        });
        await executeImportBundle({
          bundle: r19SettleOnlyBundle,
          userId: importUserId,
          userEmail: "imp@test.cz",
          options: { targetMode: "existing_company", existingCompanyId: companyId },
        });
        const [r19PrevPf] = await db.select().from(invoices).where(and(eq(invoices.companyId, companyId), eq(invoices.number, "ZF-R19-PREV")));
        const [r19Set1] = await db.select().from(invoices).where(and(eq(invoices.companyId, companyId), eq(invoices.number, "FV-R19-SET1")));
        expect(r19Set1.relatedDocumentId).toBe(r19PrevPf.id);
        expect(r19PrevPf.quoteStatus).toBe("converted");

        const r19DupSettleRes = await executeImportBundle({
          bundle: {
            ...r19SettleOnlyBundle,
            invoices: [
              {
                ...r19SettleOnlyBundle.invoices[0],
                externalId: "invoice:r19-settle-dup",
                number: "FV-R19-SET2",
              },
            ],
          },
          userId: importUserId,
          userEmail: "imp@test.cz",
          options: { targetMode: "existing_company", existingCompanyId: companyId },
        });
        expect(r19DupSettleRes.skipped.invoices).toBe(1);
        expect(r19DupSettleRes.warnings.some((w) => w.includes("ZF-R19-PREV"))).toBe(true);

        // (e) Round 20 regrese:
        // 1. Dělený 2fázový import plateb (400 Kč v 1. fázi -> dávka A 200 Kč -> dávka B 200 Kč) zůstane na 400 Kč (ne 600 Kč)!
        const r20SplitBundle = manymiImportBundleSchema.parse({
          exportedAt: now,
          company: { name: "R20 Import s.r.o.", ico: "99887766" },
          invoices: [
            {
              externalId: "invoice:r20-split",
              docType: "invoice",
              number: "FV-R20-SPLIT",
              status: "issued",
              issueDate: "2026-07-01",
              duzp: "2026-07-01",
              dueDate: "2026-07-15",
              currency: "CZK",
              vatMode: "standard",
              customer: { name: "Klient Split", street: "S 20", city: "Praha", zip: "11000" },
              subtotalMinor: 100_000,
              vatTotalMinor: 0,
              totalMinor: 100_000,
              paidMinor: 40_000,
              paidAt: "2026-07-02",
              items: [{ description: "Služba", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100_000, priceType: "without_vat", vatRate: 0, subtotalMinor: 100_000, vatMinor: 0, totalMinor: 100_000 }],
            },
          ],
          payments: [],
        });
        await executeImportBundle({
          bundle: r20SplitBundle,
          userId: importUserId,
          userEmail: "imp@test.cz",
          options: { targetMode: "existing_company", existingCompanyId: companyId, importPayments: false },
        });
        await executeImportBundle({
          bundle: {
            ...r20SplitBundle,
            payments: [
              { externalId: "pay:r20-split-1", direction: "in", amountMinor: 20_000, currency: "CZK", paidAt: "2026-07-02", method: "bank_transfer", variableSymbol: "2001", note: "Část 1", invoiceExternalId: "invoice:r20-split" },
            ],
          },
          userId: importUserId,
          userEmail: "imp@test.cz",
          options: { targetMode: "existing_company", existingCompanyId: companyId, importInvoices: false, importPayments: true },
        });
        await executeImportBundle({
          bundle: {
            ...r20SplitBundle,
            payments: [
              { externalId: "pay:r20-split-2", direction: "in", amountMinor: 20_000, currency: "CZK", paidAt: "2026-07-03", method: "bank_transfer", variableSymbol: "2002", note: "Část 2", invoiceExternalId: "invoice:r20-split" },
            ],
          },
          userId: importUserId,
          userEmail: "imp@test.cz",
          options: { targetMode: "existing_company", existingCompanyId: companyId, importInvoices: false, importPayments: true },
        });
        const [r20SplitInv] = await db.select().from(invoices).where(and(eq(invoices.companyId, companyId), eq(invoices.number, "FV-R20-SPLIT")));
        expect(r20SplitInv.paidMinor).toBe(40_000);
        expect(r20SplitInv.legacyPaidMinor).toBe(0);
        expect(r20SplitInv.pendingImportPaidMinor).toBe(0);
      } finally {
        await db.delete(companies).where(eq(companies.id, companyId));
      }
    },
    20000,
  );

  it(
    "Smazání omylem vystavené faktury před předáním zákazníkovi vrátí číselnou řadu, zásoby i stav zálohy",
    async () => {
      await ensureDatabaseReady();
      const companyId = crypto.randomUUID();
      const now = new Date().toISOString();
      const seqId = crypto.randomUUID();
      const catId = crypto.randomUUID();

      await db.insert(companies).values({
        id: companyId,
        name: "Rollback Test s.r.o.",
        ico: "27082440",
        dic: "CZ27082440",
        vatPayer: true,
        vatStatus: "vat_payer",
        street: "Testovací 1",
        city: "Praha",
        zip: "11000",
        country: "Česká republika",
        registryNote: "OR Městský soud v Praze, oddíl C, vložka 12345",
        createdAt: now,
        updatedAt: now,
      });
      await db.insert(numberSequences).values({
        id: seqId,
        companyId,
        docType: "invoice",
        name: "Faktury 2026",
        prefix: "FV",
        separator: "-",
        year: 2026,
        nextNumber: 1,
        padding: 4,
        isDefault: true,
        createdAt: now,
      });
      await db.insert(catalogItems).values({
        id: catId,
        companyId,
        name: "Skladové zboží",
        sku: "SKU-RB-1",
        unit: "ks",
        unitPriceMinor: 50_000,
        priceType: "without_vat",
        vatRate: 21,
        trackStock: true,
        stockQuantityMilli: 10_000, // 10 ks
        createdAt: now,
        updatedAt: now,
      });

      try {
        const [company] = await db.select().from(companies).where(eq(companies.id, companyId));
        const customer = {
          name: "Odběratel Rollback s.r.o.",
          ico: "12345679",
          dic: "CZ12345679",
          vatPayer: true,
          street: "Ulice 1",
          city: "Brno",
          zip: "60200",
          country: "Česká republika",
        };

        // 1. Vystavíme FV2026-0001 a FV2026-0002 (s odečtem 2 ks ze skladu)
        const inv1 = await createOrIssueDocument({
          company,
          action: "issue",
          docType: "invoice",
          sequenceId: seqId,
          customer,
          issueDate: "2026-06-01",
          duzp: "2026-06-01",
          dueDate: "2026-06-15",
          paymentMethod: "bank_transfer",
          currency: "CZK",
          vatMode: "standard",
          vatRegime: "domestic",
          items: [{ description: "Položka 1", quantityMilli: 1000, unit: "ks", unitPriceMinor: 10_000, vatRate: 21 }],
        });
        expect(inv1.number).toBe("FV2026-0001");

        const inv2 = await createOrIssueDocument({
          company,
          action: "issue",
          docType: "invoice",
          sequenceId: seqId,
          customer,
          issueDate: "2026-06-02",
          duzp: "2026-06-02",
          dueDate: "2026-06-16",
          paymentMethod: "bank_transfer",
          currency: "CZK",
          vatMode: "standard",
          vatRegime: "domestic",
          items: [
            {
              description: "Skladové zboží",
              catalogItemId: catId,
              quantityMilli: 2000,
              unit: "ks",
              unitPriceMinor: 50_000,
              vatRate: 21,
            },
          ],
        });
        expect(inv2.number).toBe("FV2026-0002");

        const [catAfterIssue] = await db.select().from(catalogItems).where(eq(catalogItems.id, catId));
        expect(catAfterIssue.stockQuantityMilli).toBe(8_000);

        // 2. Starší fakturu FV2026-0001 NELZE smazat (po ní existuje FV2026-0002 -> mezera v řadě!)
        const [inv1Row] = await db.select().from(invoices).where(eq(invoices.id, inv1.id));
        const elig1 = await checkIssuedDocumentDeletable(companyId, inv1Row);
        expect(elig1.canDelete).toBe(false);
        await expect(
          deleteDocument({ companyId, invoiceId: inv1.id, actorLabel: "test" }),
        ).rejects.toMatchObject({ status: 409 });

        // 3. Poslední fakturu FV2026-0002 LZE smazat — vrátí řadu na 2, obnoví sklad na 10 ks a zapíše audit `deleted`
        const [inv2Row] = await db.select().from(invoices).where(eq(invoices.id, inv2.id));
        const elig2 = await checkIssuedDocumentDeletable(companyId, inv2Row);
        expect(elig2.canDelete).toBe(true);
        expect(elig2.willRollbackSequence).toBe(true);

        const delRes = await deleteDocument({
          companyId,
          invoiceId: inv2.id,
          actorLabel: "test",
          reason: "Omylem vystaveno",
        });
        expect(delRes.wasIssued).toBe(true);
        expect(delRes.sequenceRolledBack).toBe(true);
        expect(delRes.nextSequenceNumber).toBe(2);

        const [seqAfterDel] = await db.select().from(numberSequences).where(eq(numberSequences.id, seqId));
        expect(seqAfterDel.nextNumber).toBe(2);
        const [catAfterDel] = await db.select().from(catalogItems).where(eq(catalogItems.id, catId));
        expect(catAfterDel.stockQuantityMilli).toBe(10_000);
        const movesAfterDel = await db
          .select()
          .from(stockMovements)
          .where(and(eq(stockMovements.companyId, companyId), eq(stockMovements.sourceDocId, inv2.id)));
        expect(movesAfterDel).toHaveLength(0);
        const [auditDel] = await db
          .select()
          .from(documentAuditEvents)
          .where(
            and(
              eq(documentAuditEvents.companyId, companyId),
              eq(documentAuditEvents.documentId, inv2.id),
              eq(documentAuditEvents.action, "deleted"),
            ),
          );
        expect(auditDel).toBeDefined();

        // 4. Další vystavená faktura znovu dostane FV2026-0002 bez mezery!
        const inv2Again = await createOrIssueDocument({
          company,
          action: "issue",
          docType: "invoice",
          sequenceId: seqId,
          customer,
          issueDate: "2026-06-03",
          duzp: "2026-06-03",
          dueDate: "2026-06-17",
          paymentMethod: "bank_transfer",
          currency: "CZK",
          vatMode: "standard",
          vatRegime: "domestic",
          items: [{ description: "Opravená položka", quantityMilli: 1000, unit: "ks", unitPriceMinor: 20_000, vatRate: 21 }],
        });
        expect(inv2Again.number).toBe("FV2026-0002");

        // 5. Jakmile je faktura odeslána zákazníkovi (`sentAt`), smazání je zablokováno (409)!
        await db
          .update(invoices)
          .set({ sentAt: now })
          .where(and(eq(invoices.companyId, companyId), eq(invoices.id, inv2Again.id)));
        const [sentRow] = await db.select().from(invoices).where(eq(invoices.id, inv2Again.id));
        expect((await checkIssuedDocumentDeletable(companyId, sentRow)).canDelete).toBe(false);
        await expect(
          deleteDocument({ companyId, invoiceId: inv2Again.id, actorLabel: "test" }),
        ).rejects.toMatchObject({ status: 409 });

        // 6. Smazání omylem vystavené vyúčtovací faktury vrátí zdrojovou zálohu zpět do `open` i číselnou řadu
        const pf = await createOrIssueDocument({
          company,
          action: "issue",
          docType: "proforma",
          customer,
          issueDate: "2026-06-04",
          duzp: "2026-06-04",
          dueDate: "2026-06-18",
          paymentMethod: "bank_transfer",
          currency: "CZK",
          vatMode: "standard",
          vatRegime: "domestic",
          items: [{ description: "Záloha", quantityMilli: 1000, unit: "ks", unitPriceMinor: 30_000, vatRate: 21 }],
        });
        const settleInv = await createOrIssueDocument({
          company,
          action: "issue",
          docType: "invoice",
          sequenceId: seqId,
          relatedDocumentId: pf.id,
          customer,
          issueDate: "2026-06-05",
          duzp: "2026-06-05",
          dueDate: "2026-06-19",
          paymentMethod: "bank_transfer",
          currency: "CZK",
          vatMode: "standard",
          vatRegime: "domestic",
          items: [{ description: "Vyúčtování", quantityMilli: 1000, unit: "ks", unitPriceMinor: 30_000, vatRate: 21 }],
        });
        expect(settleInv.number).toBe("FV2026-0003");
        const [pfConverted] = await db.select().from(invoices).where(eq(invoices.id, pf.id));
        expect(pfConverted.quoteStatus).toBe("converted");

        const delSettle = await deleteDocument({
          companyId,
          invoiceId: settleInv.id,
          actorLabel: "test",
        });
        expect(delSettle.sequenceRolledBack).toBe(true);
        expect(delSettle.nextSequenceNumber).toBe(3);
        const [pfRestored] = await db.select().from(invoices).where(eq(invoices.id, pf.id));
        expect(pfRestored.quoteStatus).toBe("open");
      } finally {
        await db.delete(companies).where(eq(companies.id, companyId));
      }
    },
    20000,
  );
});
