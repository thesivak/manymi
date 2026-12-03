/**
 * Regresní testy MAN-9 nad skutečnou PostgreSQL databází: import runner, vystavení konceptu,
 * daňový doklad k platbě, nastavení řad a historie plateb na detailu dokladu.
 *
 * Běží jen proti lokální testovací databázi (TEST_DATABASE_URL na localhost/127.0.0.1),
 * nikdy proti DATABASE_URL z .env — ta míří na produkci. Bez ní se testy přeskočí:
 *   TEST_DATABASE_URL=postgres://test@127.0.0.1:55432/manymi_test pnpm vitest run src/__tests__/numbering-tax-document.db.test.ts
 */
import crypto from "node:crypto";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => {
  const url = process.env.TEST_DATABASE_URL ?? "";
  const isLocal = /^postgres(ql)?:\/\/[^@]*@(localhost|127\.0\.0\.1)(:\d+)?\//.test(url);
  if (isLocal) process.env.DATABASE_URL = url;
  return { enabled: isLocal, ctx: { current: null as unknown } };
});

vi.mock("@/lib/auth", () => ({ getAuthContext: async () => env.ctx.current }));

import { and, eq, sql } from "drizzle-orm";
import { db, ensureDatabaseReady } from "@/db";
import {
  companies,
  companyMemberships,
  invoiceItems,
  invoices,
  numberSequences,
  paymentAllocations,
  payments,
  type Company,
} from "@/db/schema";
import { deterministicImportUuid, manymiImportBundleSchema } from "@/lib/import/bundle";
import { executeImportBundle } from "@/lib/import/runner";
import { loadPaymentHistory } from "@/lib/payment-history";
import { PaymentHistoryList } from "@/components/PaymentHistoryList";
import { PATCH as patchInvoice } from "@/app/api/invoices/[id]/route";
import { POST as invoiceAction } from "@/app/api/invoices/[id]/actions/route";
import { POST as createInvoice } from "@/app/api/invoices/route";
import { reverseInvoicePayment } from "@/lib/domain/settlement";
import { todayIso } from "@/lib/domain/czech";
import { POST as settingsPost } from "@/app/api/settings/route";

const suite = env.enabled ? describe : describe.skip;
const NOW = "2026-12-03T12:00:00.000Z";
const USER = `test-user-${crypto.randomUUID()}`;
let company: Company;

function uid(p: string) {
  return `${p}-${crypto.randomUUID()}`;
}

function req(body: unknown) {
  return new Request("http://localhost/x", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });

/**
 * Počká, až na transakci s daným backend PID čeká jiná transakce (pg_blocking_pids) —
 * cílí přesně na blokující transakci testu, ne na libovolné čekání ve sdílené DB.
 */
async function waitUntilBlockedBy(blockerPid: number, timeoutMs = 10_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const rows = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from pg_stat_activity
          where datname = current_database() and ${blockerPid}::int = any(pg_blocking_pids(pid))`,
    );
    if (Number(rows[0]?.n ?? 0) > 0) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("Vystavení nikdy nečekalo na zámek zálohy.");
}

/**
 * Spustí transakci, která zamkne a změní zálohu a drží zámek, dokud neskončí `whileHeld`.
 * Zámek se uvolní ve `finally`, takže selhání ani timeout ho nenechají viset.
 */
async function whileHoldingLockedChange(
  change: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<void>,
  whileHeld: (blockerPid: number) => Promise<void>,
) {
  let release!: () => void;
  const hold = new Promise<void>((r) => (release = r));
  let changed!: (pid: number) => void;
  let failed!: (err: unknown) => void;
  const changedSignal = new Promise<number>((res, rej) => {
    changed = res;
    failed = rej;
  });
  const done = db
    .transaction(async (tx) => {
      const [{ pid }] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid()::int as pid`);
      await change(tx);
      changed(Number(pid));
      await hold;
    })
    .catch((err) => {
      failed(err);
      throw err;
    });
  try {
    await whileHeld(await changedSignal);
  } finally {
    release();
    await done;
  }
}

async function insertDoc(values: Partial<typeof invoices.$inferInsert> & { number: string }) {
  const id = uid("inv");
  await db.insert(invoices).values({
    id,
    companyId: company.id,
    docType: "invoice",
    status: "issued",
    issueDate: "2026-12-01",
    duzp: "2026-12-01",
    dueDate: "2026-12-15",
    currency: "CZK",
    supplierSnapshotJson: JSON.stringify({ name: "Dodavatel" }),
    customerSnapshotJson: JSON.stringify({ name: "Odběratel" }),
    bankSnapshotJson: JSON.stringify({ accountNumber: "6755832339/0800", iban: "CZ6608000000006755832339" }),
    createdAt: NOW,
    updatedAt: NOW,
    ...values,
  });
  const total = values.totalMinor ?? 0;
  await db.insert(invoiceItems).values({
    id: uid("item"),
    invoiceId: id,
    position: 0,
    description: "Služby",
    quantityMilli: 1000,
    unit: "ks",
    unitPriceMinor: total,
    vatRate: 0,
    subtotalMinor: total,
    vatMinor: 0,
    totalMinor: total,
  });
  return id;
}

async function pay(invoiceId: string, amountMinor: number, paidAt: string, note = "Platba") {
  const paymentId = uid("pay");
  await db.insert(payments).values({
    id: paymentId,
    companyId: company.id,
    amountMinor,
    paidAt,
    note,
    createdAt: NOW,
  });
  await db.insert(paymentAllocations).values({
    id: uid("alloc"),
    paymentId,
    invoiceId,
    amountMinor,
    createdAt: NOW,
  });
  await db
    .update(invoices)
    .set({ paidMinor: amountMinor, paidAt })
    .where(eq(invoices.id, invoiceId));
  return paymentId;
}

suite("MAN-9 regrese nad databází", () => {
  beforeAll(async () => {
    await ensureDatabaseReady();
    const id = uid("test-co");
    await db.insert(companies).values({
      id,
      name: "Test Číslování s.r.o.",
      ico: "23010282",
      vatPayer: false,
      createdAt: NOW,
      updatedAt: NOW,
    });
    await db.insert(companyMemberships).values({
      id: uid("m"),
      companyId: id,
      userId: USER,
      role: "owner",
      createdAt: NOW,
    });
    [company] = await db.select().from(companies).where(eq(companies.id, id));
    env.ctx.current = {
      userId: USER,
      userEmail: "test@example.invalid",
      userName: "Test",
      activeCompany: company,
      companies: [company],
      role: "owner",
      impersonating: false,
    };
  });

  afterAll(async () => {
    if (company) await db.delete(companies).where(eq(companies.id, company.id));
  });

  describe("import runner — číselné řady", () => {
    const bundle = (sequences: unknown[]) =>
      manymiImportBundleSchema.parse({
        exportedAt: NOW,
        company: { name: "Test Číslování s.r.o." },
        sequences,
      });
    const run = (b: ReturnType<typeof bundle>) =>
      executeImportBundle({
        bundle: b,
        userId: USER,
        userEmail: "test@example.invalid",
        options: { targetMode: "existing_company", existingCompanyId: company.id },
      });

    it("nepoužitá výchozí řada „Vydané faktury“ (2026-NNNN) převezme formát importu RRRRNNNN", async () => {
      const onboardingId = uid("seq");
      await db.insert(numberSequences).values({
        id: onboardingId,
        companyId: company.id,
        docType: "invoice",
        name: "Vydané faktury",
        prefix: "",
        separator: "-",
        year: 2026,
        nextNumber: 1,
        padding: 4,
        isDefault: true,
        createdAt: "2026-11-24T00:00:00.000Z",
      });
      await run(
        bundle([
          { externalId: "s-inv", docType: "invoice", name: "Výchozí", prefix: "", separator: "", year: 2026, nextNumber: 2, padding: 4, isDefault: true },
        ]),
      );
      const rows = await db
        .select()
        .from(numberSequences)
        .where(and(eq(numberSequences.companyId, company.id), eq(numberSequences.docType, "invoice")));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: onboardingId, separator: "", nextNumber: 2 });
    });

    it("opakovaný import nepoužité řady se stejnou identitou převezme nový formát", async () => {
      const def = { externalId: "s-f", docType: "proforma", name: "Řada F", prefix: "F", separator: "-", year: 2026, nextNumber: 1, padding: 4, isDefault: true };
      await run(bundle([def]));
      await run(bundle([{ ...def, separator: "", nextNumber: 3 }]));
      const seqId = deterministicImportUuid(company.id, "sequence", "proforma:F:2026");
      const [seq] = await db.select().from(numberSequences).where(eq(numberSequences.id, seqId));
      expect(seq).toMatchObject({ prefix: "F", separator: "", nextNumber: 3 });
    });

    it("opakovaný import po úpravě prefixu nespadne na primárním klíči a zachová úpravy i odkazy", async () => {
      const seqDef = { externalId: "s-tax", docType: "tax_document", name: "Řada DD", prefix: "B", separator: "", year: 2026, nextNumber: 3, padding: 4, isDefault: true };
      await run(bundle([seqDef]));
      const seqId = deterministicImportUuid(company.id, "sequence", "tax_document:B:2026");
      // Uživatel řadu přejmenuje v Nastavení a vydá z ní doklad.
      await db.update(numberSequences).set({ prefix: "BB" }).where(eq(numberSequences.id, seqId));
      const docId = await insertDoc({ number: "BB20260003", docType: "tax_document", sequenceId: seqId });

      await expect(run(bundle([{ ...seqDef, nextNumber: 5 }]))).resolves.toBeTruthy();

      const [seq] = await db.select().from(numberSequences).where(eq(numberSequences.id, seqId));
      expect(seq).toMatchObject({ prefix: "BB", nextNumber: 5 });
      const [doc] = await db.select().from(invoices).where(eq(invoices.id, docId));
      expect(doc.sequenceId).toBe(seqId);
      const all = await db
        .select()
        .from(numberSequences)
        .where(and(eq(numberSequences.companyId, company.id), eq(numberSequences.docType, "tax_document")));
      expect(all).toHaveLength(1);
    });
  });

  describe("vystavení konceptu", () => {
    it("koncept s číslem B{2026}{0003 nelze vystavit", async () => {
      const id = await insertDoc({ number: "B{2026}{0003", status: "draft", docType: "tax_document", totalMinor: 10000 });
      const res = await patchInvoice(req({ action: "issue" }), params(id));
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/nerozvinutou masku/);
      const [doc] = await db.select().from(invoices).where(eq(invoices.id, id));
      expect(doc).toMatchObject({ status: "draft", number: "B{2026}{0003" });
    });

    it("koncept z poškozené řady nelze vystavit ani s ručně opraveným číslem bez opravy řady", async () => {
      const seqId = uid("seq");
      await db.insert(numberSequences).values({
        id: seqId,
        companyId: company.id,
        docType: "proforma",
        name: "Řada proforma",
        prefix: "Z9{",
        separator: "}{",
        year: 2026,
        nextNumber: 2,
        padding: 4,
        isDefault: true,
        createdAt: NOW,
      });
      const id = await insertDoc({ number: "Z920260002", status: "draft", docType: "proforma", sequenceId: seqId, totalMinor: 10000, issuedAt: null });
      const res = await patchInvoice(req({ action: "issue" }), params(id));
      expect(res.status).toBe(409);
      expect((await res.json()).error).toMatch(/poškozený formát/);

      // Ani obejití přes storno: obnovení ani „issue“ na stornovaném konceptu neprojde.
      expect((await patchInvoice(req({ action: "cancel" }), params(id))).status).toBe(200);
      const restore = await patchInvoice(req({ action: "restore" }), params(id));
      expect(restore.status).toBe(409);
      expect((await restore.json()).error).toMatch(/poškozený formát/);
      const issueCancelled = await patchInvoice(req({ action: "issue" }), params(id));
      expect(issueCancelled.status).toBe(409);
      expect((await issueCancelled.json()).error).toMatch(/poškozený formát/);
      const [doc] = await db.select().from(invoices).where(eq(invoices.id, id));
      expect(doc).toMatchObject({ status: "cancelled", issuedAt: null });
    });

    it("obnovení stornovaného konceptu zapíše čas vystavení; další storno a obnovení projde i po poškození řady", async () => {
      const seqId = uid("seq");
      await db.insert(numberSequences).values({
        id: seqId, companyId: company.id, docType: "quote", name: "Řada Q", prefix: "Q", separator: "",
        year: 2026, nextNumber: 2, padding: 4, createdAt: NOW,
      });
      const id = await insertDoc({
        number: "Q20260001", status: "draft", docType: "quote", sequenceId: seqId, totalMinor: 10000, issuedAt: null,
      });

      // Koncept → storno → obnovení ze zdravé řady = první vystavení.
      expect((await patchInvoice(req({ action: "cancel" }), params(id))).status).toBe(200);
      expect((await patchInvoice(req({ action: "restore" }), params(id))).status).toBe(200);
      const [afterFirst] = await db.select().from(invoices).where(eq(invoices.id, id));
      expect(afterFirst.status).toBe("issued");
      expect(afterFirst.issuedAt).not.toBeNull();
      const firstIssuedAt = afterFirst.issuedAt;

      // Řada se mezitím poškodí; doklad už vystaven byl, takže další storno a obnovení projde.
      await db.update(numberSequences).set({ prefix: "Q{", separator: "}{" }).where(eq(numberSequences.id, seqId));
      expect((await patchInvoice(req({ action: "cancel" }), params(id))).status).toBe(200);
      expect((await patchInvoice(req({ action: "restore" }), params(id))).status).toBe(200);
      const [afterSecond] = await db.select().from(invoices).where(eq(invoices.id, id));
      expect(afterSecond.status).toBe("issued");
      // Původní čas vystavení se nepřepíše.
      expect(afterSecond.issuedAt).toBe(firstIssuedAt);
    });

    it("dříve vystavený a stornovaný doklad z později poškozené řady jde obnovit", async () => {
      const seqId = uid("seq");
      await db.insert(numberSequences).values({
        id: seqId, companyId: company.id, docType: "quote", name: "Řada N", prefix: "N{", separator: "}{",
        year: 2026, nextNumber: 2, padding: 4, createdAt: NOW,
      });
      const id = await insertDoc({
        number: "N20260001", status: "cancelled", docType: "quote", sequenceId: seqId, totalMinor: 10000, issuedAt: NOW,
      });
      expect((await patchInvoice(req({ action: "restore" }), params(id))).status).toBe(200);
    });

    it("číslo se složenými závorkami nelze nastavit ani úpravou", async () => {
      const id = await insertDoc({ number: "20269001", status: "draft", totalMinor: 10000 });
      const res = await patchInvoice(req({ number: "{2026}{9001" }), params(id));
      expect(res.status).toBe(400);
    });

    it("platný koncept se vystaví", async () => {
      const id = await insertDoc({ number: "20269002", status: "draft", totalMinor: 10000 });
      const res = await patchInvoice(req({ action: "issue" }), params(id));
      expect(res.status).toBe(200);
    });
  });

  describe("daňový doklad k přijaté platbě", () => {
    it("částečně uhrazenou zálohu odmítne (nevydá „Celkem uhrazeno“ na celou částku)", async () => {
      const pf = await insertDoc({ number: "Z920269101", docType: "proforma", totalMinor: 100000 });
      await pay(pf, 30000, "2026-12-02");
      const res = await invoiceAction(req({ action: "tax_document" }), params(pf));
      expect(res.status).toBe(409);
      expect((await res.json()).error).toMatch(/jen z části/);
    });

    it("zálohu bez zapsané platby odmítne", async () => {
      const pf = await insertDoc({ number: "Z920269102", docType: "proforma", totalMinor: 100000 });
      const res = await invoiceAction(req({ action: "tax_document" }), params(pf));
      expect(res.status).toBe(409);
    });

    it("k plně uhrazené záloze převezme částku a datum přijetí platby, bez QR a výzvy k platbě", async () => {
      // Vlastní řada daňových dokladů pro rok vystavení (nejstarší výchozí → vybere se).
      await db.insert(numberSequences).values({
        id: uid("seq"),
        companyId: company.id,
        docType: "tax_document",
        name: "Řada TX",
        prefix: "TX",
        separator: "",
        year: Number(todayIso().slice(0, 4)),
        nextNumber: 7,
        padding: 4,
        isDefault: true,
        createdAt: "2000-01-01T00:00:00.000Z",
      });
      const pf = await insertDoc({
        number: "Z920269103",
        docType: "proforma",
        totalMinor: 100000,
        noteBefore: "Zasíláme Vám zálohovou fakturu (výzvu k platbě):",
      });
      await pay(pf, 100000, "2026-12-02");
      const res = await invoiceAction(req({ action: "tax_document" }), params(pf));
      expect(res.status).toBe(201);
      const { id } = await res.json();
      const [doc] = await db.select().from(invoices).where(eq(invoices.id, id));
      expect(doc).toMatchObject({
        docType: "tax_document",
        paidMinor: 100000,
        paidAt: "2026-12-02",
        spaydString: "",
        showQr: false,
        relatedDocumentId: pf,
      });
      expect(doc.number).toBe(`TX${todayIso().slice(0, 4)}0007`);
      expect(doc.noteBefore).not.toMatch(/výzvu k platbě/);
    });

    it("souběžné zrušení úhrady zálohy: vystavení čeká na zámek a pak odmítne", async () => {
      const pf = await insertDoc({ number: "Z920269104", docType: "proforma", totalMinor: 100000 });
      const paymentId = await pay(pf, 100000, "2026-12-02");

      let action!: Promise<Response>;
      await whileHoldingLockedChange(
        async (tx) => {
          await reverseInvoicePayment(tx, company.id, paymentId);
        },
        async (blockerPid) => {
          action = invoiceAction(req({ action: "tax_document" }), params(pf));
          await waitUntilBlockedBy(blockerPid); // vystavení skutečně čeká na zámek zálohy
        },
      );

      const res = await action;
      expect(res.status).toBe(409);
      const created = await db
        .select()
        .from(invoices)
        .where(and(eq(invoices.relatedDocumentId, pf), eq(invoices.docType, "tax_document")));
      expect(created).toHaveLength(0);
    });

    it("souběžná úprava položek zálohy (stejná celková částka): vystavení nepřevezme staré položky", async () => {
      const pf = await insertDoc({ number: "Z920269105", docType: "proforma", totalMinor: 100000 });
      await pay(pf, 100000, "2026-12-02");

      // Souběžná úprava rozdělí položku na dvě se stejným součtem (jako PATCH: položky + updatedAt).
      let action!: Promise<Response>;
      await whileHoldingLockedChange(async (tx) => {
        await tx.select().from(invoices).where(eq(invoices.id, pf)).for("update");
        await tx.delete(invoiceItems).where(eq(invoiceItems.invoiceId, pf));
        for (const [i, part] of [60000, 40000].entries()) {
          await tx.insert(invoiceItems).values({
            id: uid("item"), invoiceId: pf, position: i, description: `Část ${i + 1}`,
            quantityMilli: 1000, unit: "ks", unitPriceMinor: part, vatRate: 0,
            subtotalMinor: part, vatMinor: 0, totalMinor: part,
          });
        }
        await tx.update(invoices).set({ updatedAt: new Date().toISOString() }).where(eq(invoices.id, pf));
      }, async (blockerPid) => {
        action = invoiceAction(req({ action: "tax_document" }), params(pf));
        await waitUntilBlockedBy(blockerPid);
      });

      const res = await action;
      expect(res.status).toBe(409);
      expect((await res.json()).error).toMatch(/mezitím změnila/);
      const created = await db
        .select()
        .from(invoices)
        .where(and(eq(invoices.relatedDocumentId, pf), eq(invoices.docType, "tax_document")));
      expect(created).toHaveLength(0);
    });
  });

  describe("ručně zakládaný daňový doklad k přijaté platbě", () => {
    const body = (extra: Record<string, unknown>) => ({
      action: "issue",
      docType: "tax_document",
      number: `MAN${crypto.randomInt(10_000_000, 99_999_999)}`,
      saveContact: false,
      customer: { name: "Odběratel" },
      issueDate: "2026-12-03",
      duzp: "2026-12-03",
      dueDate: "2026-12-17",
      vatMode: "non_vat",
      items: [{ description: "Záloha", quantityMilli: 1000, unitPriceMinor: 50000, vatRate: 0 }],
      ...extra,
    });

    it("bez zapsané přijaté platby ho nelze vystavit", async () => {
      const res = await createInvoice(req(body({})));
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/datum přijetí platby/);
    });

    it("přijatá částka musí odpovídat dokladu a datum nesmí být v budoucnosti", async () => {
      expect((await createInvoice(req(body({ receivedAt: "2026-12-02", receivedAmountMinor: 30000 })))).status).toBe(400);
      expect((await createInvoice(req(body({ receivedAt: "2999-01-01", receivedAmountMinor: 50000 })))).status).toBe(400);
    });

    it("se zapsanou platbou uloží přijatou částku a datum přijetí", async () => {
      const res = await createInvoice(req(body({ receivedAt: "2026-12-02", receivedAmountMinor: 50000 })));
      expect(res.status).toBe(201);
      const { id } = await res.json();
      const [doc] = await db.select().from(invoices).where(eq(invoices.id, id));
      expect(doc).toMatchObject({ status: "issued", paidMinor: 50000, paidAt: "2026-12-02", spaydString: "" });
    });

    it("stornovaný koncept bez platby nelze obnovit do stavu vystaveno", async () => {
      const res = await createInvoice(req(body({ action: "draft" })));
      const { id } = await res.json();
      expect((await patchInvoice(req({ action: "cancel" }), params(id))).status).toBe(200);
      const restore = await patchInvoice(req({ action: "restore" }), params(id));
      expect(restore.status).toBe(409);
      expect((await restore.json()).error).toMatch(/datum přijetí platby/);
      const [doc] = await db.select().from(invoices).where(eq(invoices.id, id));
      expect(doc.status).toBe("cancelled");
    });

    it("nemožné datum přijetí (30. 2.) odmítne", async () => {
      const res = await createInvoice(req(body({ receivedAt: "2026-02-30", receivedAmountMinor: 50000 })));
      expect(res.status).toBe(400);
    });

    it("koncept se zapsanou platbou jde opravit na nižší částku i přijatou platbu", async () => {
      const res = await createInvoice(
        req(body({ action: "draft", receivedAt: "2026-12-02", receivedAmountMinor: 50000 })),
      );
      expect(res.status).toBe(201);
      const { id } = await res.json();
      const fix = await patchInvoice(
        req({
          items: [{ description: "Záloha", quantityMilli: 1000, unitPriceMinor: 30000, vatRate: 0 }],
          receivedAmountMinor: 30000,
        }),
        params(id),
      );
      expect(fix.status).toBe(200);
      const [doc] = await db.select().from(invoices).where(eq(invoices.id, id));
      expect(doc).toMatchObject({ status: "draft", totalMinor: 30000, paidMinor: 30000, paidAt: "2026-12-02" });
    });

    it("koncept bez platby lze uložit, ale vystavit až s datem přijetí", async () => {
      const res = await createInvoice(req(body({ action: "draft" })));
      expect(res.status).toBe(201);
      const { id } = await res.json();
      expect((await patchInvoice(req({ action: "issue" }), params(id))).status).toBe(400);
      const ok = await patchInvoice(
        req({ action: "issue", receivedAt: "2026-12-02", receivedAmountMinor: 50000 }),
        params(id),
      );
      expect(ok.status).toBe(200);
      const [doc] = await db.select().from(invoices).where(eq(invoices.id, id));
      expect(doc).toMatchObject({ status: "issued", paidMinor: 50000, paidAt: "2026-12-02" });
    });
  });

  describe("nastavení číselných řad", () => {
    it("nová řada bez oddělovače dostane formát bez pomlčky", async () => {
      const res = await settingsPost(
        req({ kind: "upsert_sequence", name: "Faktury 2031", prefix: "", year: 2031, nextNumber: 1 }),
      );
      expect(res.status).toBe(201);
      const { id } = await res.json();
      const [seq] = await db.select().from(numberSequences).where(eq(numberSequences.id, id));
      expect(seq.separator).toBe("");
    });

    it("oddělovač „}{“ odmítne a prázdným oddělovačem poškozenou řadu opraví", async () => {
      const id = uid("seq");
      await db.insert(numberSequences).values({
        id,
        companyId: company.id,
        docType: "received_invoice",
        name: "Řada DF",
        prefix: "DF{",
        separator: "}{",
        year: 2026,
        nextNumber: 3,
        padding: 4,
        createdAt: NOW,
      });
      const base = { kind: "upsert_sequence", id, name: "Řada DF", year: 2026, nextNumber: 3, padding: 4 };
      const bad = await settingsPost(req({ ...base, prefix: "DF", separator: "}{" }));
      expect(bad.status).toBe(400);
      const ok = await settingsPost(req({ ...base, prefix: "DF", separator: "" }));
      expect(ok.status).toBe(200);
      const [seq] = await db.select().from(numberSequences).where(eq(numberSequences.id, id));
      expect(seq).toMatchObject({ prefix: "DF", separator: "" });
    });
  });

  describe("historie plateb na detailu dokladu", () => {
    it("vyúčtování ukazuje platbu zálohy (jen ke čtení) i vlastní doplatek (lze odebrat)", async () => {
      const pf = await insertDoc({ number: "Z920269201", docType: "proforma", totalMinor: 100000 });
      await pay(pf, 100000, "2026-12-02", "Záloha");
      const settlement = await insertDoc({
        number: "20269201",
        totalMinor: 20000,
        proformaDeductionMinor: 100000,
        relatedDocumentId: pf,
      });
      const ownPayment = await pay(settlement, 20000, "2026-12-10", "Doplatek");

      const [inv] = await db.select().from(invoices).where(eq(invoices.id, settlement));
      const history = await loadPaymentHistory(company.id, inv);
      expect(history.own.map((p) => p.paymentId)).toEqual([ownPayment]);
      expect(history.source).toMatchObject({ id: pf, number: "Z920269201" });
      expect(history.source?.payments).toHaveLength(1);

      const html = renderToStaticMarkup(
        h(PaymentHistoryList, { history, currency: "CZK", busy: false, onDelete: () => {} }),
      );
      expect(html).toContain("Historie plateb (2)");
      expect(html).toContain("Doplatek");
      expect(html).toContain("Záloha");
      expect(html).toContain(`href="/faktury/${pf}"`);
      // Odebrat jde jen vlastní úhrada.
      expect(html.match(/Odebrat/g)).toHaveLength(1);
    });

    it("daňový doklad ukazuje platbu zálohy; zdroj, který není zálohou, se neukáže", async () => {
      const pf = await insertDoc({ number: "Z920269202", docType: "proforma", totalMinor: 50000 });
      await pay(pf, 50000, "2026-12-02");
      const tax = await insertDoc({ number: "DD20269202", docType: "tax_document", totalMinor: 50000, relatedDocumentId: pf });
      const [taxDoc] = await db.select().from(invoices).where(eq(invoices.id, tax));
      const history = await loadPaymentHistory(company.id, taxDoc);
      expect(history.own).toHaveLength(0);
      expect(history.source?.payments).toHaveLength(1);

      const notProforma = await insertDoc({ number: "20269203", totalMinor: 50000 });
      await pay(notProforma, 50000, "2026-12-02");
      const odd = await insertDoc({ number: "DD20269203", docType: "tax_document", totalMinor: 50000, relatedDocumentId: notProforma });
      const [oddDoc] = await db.select().from(invoices).where(eq(invoices.id, odd));
      expect((await loadPaymentHistory(company.id, oddDoc)).source).toBeNull();
    });
  });
});
