import crypto from "node:crypto";
import { and, asc, desc, eq, isNull } from "drizzle-orm";
import { db, ensureDatabaseReady } from "@/db";
import {
  apiKeys,
  bankAccounts,
  companies,
  contacts,
  invoiceItems,
  invoices,
  paymentAllocations,
  payments,
  type Company,
} from "@/db/schema";
import {
  addDaysIso,
  buildSpayd,
  czechAccountToIban,
  extractVariableSymbol,
  isRealIsoDate,
  todayIso,
} from "@/lib/domain/czech";
import { lookupAresByIco } from "@/lib/domain/ares";
import { deriveInvoiceStatus } from "@/lib/domain/invoice-status";
import { allocateDocumentNumber, NumberingError } from "@/lib/domain/numbering";
import {
  calculateInvoiceTotals,
  formatCzk,
  isReceivableDocType,
  isRevenueDocType,
  toCzkMinor,
  type VatMode,
} from "@/lib/domain/money";

export const MCP_PROTOCOL_VERSION = "2025-03-26";

export function hashApiKey(rawKey: string): string {
  return crypto.createHash("sha256").update(rawKey).digest("hex");
}

export function generateApiKey(): { rawKey: string; keyPrefix: string; keyHash: string } {
  const randomPart = crypto.randomBytes(24).toString("base64url");
  const rawKey = `mnm_live_${randomPart}`;
  return {
    rawKey,
    keyPrefix: rawKey.slice(0, 16),
    keyHash: hashApiKey(rawKey),
  };
}

export async function authenticateMcpBearer(
  authHeader: string | null,
): Promise<{ company: Company; apiKeyId: string } | null> {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return null;
  const rawKey = authHeader.slice("Bearer ".length).trim();
  if (!rawKey) return null;

  await ensureDatabaseReady();
  const hash = hashApiKey(rawKey);
  const rows = await db
    .select({
      keyId: apiKeys.id,
      company: companies,
    })
    .from(apiKeys)
    .innerJoin(companies, eq(apiKeys.companyId, companies.id))
    .where(and(eq(apiKeys.keyHash, hash), isNull(apiKeys.revokedAt)));

  const match = rows[0];
  if (!match) return null;

  await db
    .update(apiKeys)
    .set({ lastUsedAt: new Date().toISOString() })
    .where(eq(apiKeys.id, match.keyId));

  return { company: match.company, apiKeyId: match.keyId };
}

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const MCP_TOOLS: McpToolDef[] = [
  {
    name: "get_dashboard_summary",
    description:
      "Vrátí finanční přehled aktivní firmy v Manymi: fakturaci za aktuální měsíc, neuhrazené pohledávky, faktury po splatnosti, celkový obrat za rok a informativní součet DPH na výstupu.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "list_invoices",
    description:
      "Vypíše vydané faktury a koncepty firmy. Umožňuje filtrovat podle stavu (draft, sent, partial, overdue, paid, cancelled) a hledat podle čísla, odběratele nebo IČO.",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["all", "draft", "sent", "partial", "overdue", "paid", "cancelled"],
          description: "Filtr stavu faktury (výchozí: all).",
        },
        search: {
          type: "string",
          description: "Textové hledání v čísle dokladu, názvu odběratele nebo IČO.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximální počet vrácených faktur (výchozí: 25).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_invoice",
    description:
      "Vrátí kompletní detail jedné faktury podle ID nebo čísla faktury (položky, součty, odběratel, SPAYD QR řetězec, historie úhrad a cesta k PDF).",
    inputSchema: {
      type: "object",
      properties: {
        invoiceId: { type: "string", description: "UUID faktury." },
        number: { type: "string", description: "Číslo faktury (např. 2026-0017)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "create_invoice",
    description:
      "Vytvoří novou fakturu v CZK — výchozí je koncept, vystaví se jen s action=issue. Číslo se přidělí z výchozí číselné řady faktur pro rok data vystavení; volitelně načte odběratele z ARES podle IČO, spočítá DPH a SPAYD QR kód.",
    inputSchema: {
      type: "object",
      required: ["items"],
      properties: {
        action: {
          type: "string",
          enum: ["draft", "issue"],
          description:
            "draft = uložit jako koncept (výchozí), issue = rovnou vystavit. Jiná hodnota je chyba.",
        },
        customerIco: {
          type: "string",
          description: "8místné české IČO odběratele — pokud není zadán název, údaje se načtou živě z ARES.",
        },
        customerName: {
          type: "string",
          description: "Název odběratele (povinný, pokud není zadáno platné customerIco).",
        },
        customerEmail: { type: "string" },
        dueDays: {
          type: "integer",
          minimum: 0,
          maximum: 365,
          description: "Splatnost ve dnech (výchozí dle nastavení firmy).",
        },
        vatMode: {
          type: "string",
          enum: ["standard", "reverse_charge", "non_vat"],
          description: "Režim DPH (výchozí dle nastavení firmy).",
        },
        discountPercent: { type: "integer", minimum: 0, maximum: 100 },
        roundToWhole: { type: "boolean" },
        noteAfter: { type: "string" },
        items: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            required: ["description", "unitPriceCzk"],
            properties: {
              description: { type: "string" },
              quantity: { type: "number", description: "Množství (výchozí 1)." },
              unit: { type: "string", description: "Jednotka (výchozí ks)." },
              unitPriceCzk: {
                type: "number",
                minimum: 0,
                description: "Jednotková cena bez DPH v Kč (faktury z MCP se vystavují v CZK).",
              },
              vatRate: { type: "integer", enum: [0, 12, 21], description: "Sazba DPH (výchozí 21)." },
            },
          },
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "record_payment",
    description:
      "Zapíše plnou nebo částečnou úhradu k vystavené faktuře (podle invoiceId nebo čísla faktury). Částka musí být kladná, nesmí překročit zbývající dlužnou částku a musí být v měně faktury.",
    inputSchema: {
      type: "object",
      properties: {
        invoiceId: { type: "string" },
        number: { type: "string" },
        amount: {
          type: "number",
          exclusiveMinimum: 0,
          description: "Uhrazená částka v měně uvedené v currency (např. 12100.50).",
        },
        currency: {
          type: "string",
          description:
            "Měna částky amount (ISO 4217, výchozí CZK). Musí odpovídat měně faktury.",
        },
        amountCzk: {
          type: "number",
          exclusiveMinimum: 0,
          description: "Zkratka pro amount v CZK — pouze pro faktury v CZK.",
        },
        paidAt: {
          type: "string",
          description: "Datum úhrady YYYY-MM-DD (výchozí dnes, nesmí být v budoucnosti).",
        },
        method: {
          type: "string",
          enum: ["bank_transfer", "cash", "card"],
          description: "Způsob úhrady (výchozí bank_transfer).",
        },
        note: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_contacts",
    description: "Vrátí adresář odběratelů firmy včetně jejich IČO, DIČ, adresy a celkového obratu.",
    inputSchema: {
      type: "object",
      properties: {
        search: { type: "string", description: "Volitelné hledání podle názvu nebo IČO." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "lookup_ares",
    description:
      "Ověří české IČO (modulo 11) a načte aktuální údaje subjektu z veřejného registru ARES MFČR.",
    inputSchema: {
      type: "object",
      required: ["ico"],
      properties: {
        ico: { type: "string", description: "8místné české IČO (např. 27082440)." },
      },
      additionalProperties: false,
    },
  },
];

export async function callMcpTool(
  company: Company,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
  try {
    const result = await executeMcpTool(company, name, args);
    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
    };
  } catch (err) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: err instanceof Error ? err.message : "Chyba při vykonání MCP nástroje.",
        },
      ],
    };
  }
}

const LIST_STATUSES = ["all", "draft", "sent", "partial", "overdue", "paid", "cancelled"] as const;
type ListStatus = (typeof LIST_STATUSES)[number];
const CREATE_ACTIONS = ["draft", "issue"] as const;
const VAT_MODES = ["standard", "reverse_charge", "non_vat"] as const;
const PAYMENT_METHODS = ["bank_transfer", "cash", "card"] as const;

function isOneOf<T extends string>(allowed: readonly T[], value: string): value is T {
  return (allowed as readonly string[]).includes(value);
}

function optionalInteger(
  args: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
): number | undefined {
  const v = args[key];
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    throw new Error(`Argument ${key} musí být celé číslo v rozsahu ${min}–${max}.`);
  }
  return v;
}

async function executeMcpTool(
  company: Company,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const today = todayIso();

  switch (name) {
    case "get_dashboard_summary": {
      const currentYear = today.slice(0, 4);
      const currentMonth = today.slice(0, 7);
      const rows = await db
        .select()
        .from(invoices)
        .where(eq(invoices.companyId, company.id));

      const issuedRevenue = rows.filter(
        (r) => r.status === "issued" && isRevenueDocType(r.docType),
      );
      const issuedReceivables = rows.filter(
        (r) => r.status === "issued" && isReceivableDocType(r.docType),
      );
      const monthRows = issuedRevenue.filter((r) => r.issueDate.startsWith(currentMonth));
      const yearRows = issuedRevenue.filter((r) => r.issueDate.startsWith(`${currentYear}-`));

      let unpaidMinor = 0;
      let unpaidCount = 0;
      let overdueMinor = 0;
      let overdueCount = 0;

      for (const inv of issuedReceivables) {
        const st = deriveInvoiceStatus(inv, today);
        const remCzk = toCzkMinor(st.remainingMinor, inv.currency, inv.exchangeRateMilli);
        if (st.remainingMinor > 0) {
          unpaidMinor += remCzk;
          unpaidCount += 1;
        }
        if (st.derived === "overdue") {
          overdueMinor += remCzk;
          overdueCount += 1;
        }
      }

      const monthMinor = monthRows.reduce(
        (a, r) => a + toCzkMinor(r.totalMinor, r.currency, r.exchangeRateMilli),
        0,
      );
      const monthVatMinor = monthRows.reduce(
        (a, r) => a + toCzkMinor(r.vatTotalMinor, r.currency, r.exchangeRateMilli),
        0,
      );
      const yearMinor = yearRows.reduce(
        (a, r) => a + toCzkMinor(r.totalMinor, r.currency, r.exchangeRateMilli),
        0,
      );

      return {
        company: { id: company.id, name: company.name, ico: company.ico, vatPayer: company.vatPayer },
        asOf: today,
        thisMonth: {
          count: monthRows.length,
          totalCzk: monthMinor / 100,
          formatted: formatCzk(monthMinor),
          vatOutputCzk: monthVatMinor / 100,
        },
        unpaid: { count: unpaidCount, totalCzk: unpaidMinor / 100, formatted: formatCzk(unpaidMinor) },
        overdue: { count: overdueCount, totalCzk: overdueMinor / 100, formatted: formatCzk(overdueMinor) },
        thisYear: { count: yearRows.length, totalCzk: yearMinor / 100, formatted: formatCzk(yearMinor) },
      };
    }

    case "list_invoices": {
      let statusFilter: ListStatus = "all";
      if (args.status !== undefined) {
        if (typeof args.status !== "string" || !isOneOf(LIST_STATUSES, args.status)) {
          throw new Error(
            `Neplatný argument status. Povolené hodnoty: ${LIST_STATUSES.join(", ")}.`,
          );
        }
        statusFilter = args.status;
      }
      if (args.search !== undefined && typeof args.search !== "string") {
        throw new Error("Argument search musí být text.");
      }
      const search = typeof args.search === "string" ? args.search.trim().toLowerCase() : "";
      let limit = 25;
      if (args.limit !== undefined) {
        if (
          typeof args.limit !== "number" ||
          !Number.isInteger(args.limit) ||
          args.limit < 1 ||
          args.limit > 100
        ) {
          throw new Error("Argument limit musí být celé číslo v rozsahu 1–100.");
        }
        limit = args.limit;
      }

      const rows = await db
        .select()
        .from(invoices)
        .where(eq(invoices.companyId, company.id))
        .orderBy(desc(invoices.issueDate), desc(invoices.createdAt));

      const mapped = rows
        .map((inv) => {
          const customer = JSON.parse(inv.customerSnapshotJson) as { name?: string; ico?: string };
          const derived = deriveInvoiceStatus(inv, today);
          return {
            id: inv.id,
            number: inv.number,
            customerName: customer.name ?? "",
            customerIco: customer.ico ?? "",
            issueDate: inv.issueDate,
            dueDate: inv.dueDate,
            totalCzk: inv.totalMinor / 100,
            paidCzk: inv.paidMinor / 100,
            remainingCzk: derived.remainingMinor / 100,
            currency: inv.currency,
            status: derived.derived,
            statusLabel: derived.label,
            dueSubtext: derived.dueSubtext,
            pdfPath: `/api/invoices/${inv.id}/pdf`,
          };
        })
        .filter((r) => {
          if (statusFilter !== "all" && r.status !== statusFilter) return false;
          if (!search) return true;
          return (
            r.number.toLowerCase().includes(search) ||
            r.customerName.toLowerCase().includes(search) ||
            r.customerIco.includes(search)
          );
        })
        .slice(0, limit);

      return { count: mapped.length, invoices: mapped };
    }

    case "get_invoice": {
      const invoiceId = typeof args.invoiceId === "string" ? args.invoiceId : "";
      const number = typeof args.number === "string" ? args.number.trim() : "";
      if (!invoiceId && !number) {
        throw new Error("Zadejte buď invoiceId, nebo number.");
      }

      const [inv] = await db
        .select()
        .from(invoices)
        .where(
          and(
            eq(invoices.companyId, company.id),
            invoiceId ? eq(invoices.id, invoiceId) : eq(invoices.number, number),
          ),
        );
      if (!inv) throw new Error("Faktura nebyla nalezena.");

      const [items, allocs] = await Promise.all([
        db
          .select()
          .from(invoiceItems)
          .where(eq(invoiceItems.invoiceId, inv.id))
          .orderBy(asc(invoiceItems.position)),
        db
          .select({
            paymentId: payments.id,
            amountMinor: paymentAllocations.amountMinor,
            paidAt: payments.paidAt,
            method: payments.method,
            note: payments.note,
          })
          .from(paymentAllocations)
          .innerJoin(payments, eq(paymentAllocations.paymentId, payments.id))
          .where(eq(paymentAllocations.invoiceId, inv.id)),
      ]);

      const derived = deriveInvoiceStatus(inv, today);
      return {
        id: inv.id,
        number: inv.number,
        status: derived.derived,
        statusLabel: derived.label,
        issueDate: inv.issueDate,
        duzp: inv.duzp,
        dueDate: inv.dueDate,
        variableSymbol: inv.variableSymbol,
        spaydString: inv.spaydString,
        subtotalCzk: inv.subtotalMinor / 100,
        vatTotalCzk: inv.vatTotalMinor / 100,
        totalCzk: inv.totalMinor / 100,
        paidCzk: inv.paidMinor / 100,
        remainingCzk: derived.remainingMinor / 100,
        currency: inv.currency,
        customer: JSON.parse(inv.customerSnapshotJson),
        bank: JSON.parse(inv.bankSnapshotJson),
        items: items.map((it) => ({
          description: it.description,
          quantity: it.quantityMilli / 1000,
          unit: it.unit,
          unitPriceCzk: it.unitPriceMinor / 100,
          vatRate: it.vatRate,
          subtotalCzk: it.subtotalMinor / 100,
        })),
        payments: allocs.map((a) => ({
          paymentId: a.paymentId,
          amountCzk: a.amountMinor / 100,
          paidAt: a.paidAt,
          method: a.method,
          note: a.note,
        })),
        pdfPath: `/api/invoices/${inv.id}/pdf`,
      };
    }

    case "create_invoice": {
      // E01: bez action vzniká koncept; neznámá action je chyba (nikdy tiché vystavení).
      let action: (typeof CREATE_ACTIONS)[number] = "draft";
      if (args.action !== undefined) {
        if (typeof args.action !== "string" || !isOneOf(CREATE_ACTIONS, args.action)) {
          throw new Error(
            `Neplatný argument action. Povolené hodnoty: ${CREATE_ACTIONS.join(", ")} (výchozí draft).`,
          );
        }
        action = args.action;
      }

      const rawItems = Array.isArray(args.items) ? args.items : [];
      if (rawItems.length === 0) {
        throw new Error("Zadejte alespoň jednu položku v poli items.");
      }

      const dueDaysArg = optionalInteger(args, "dueDays", 0, 365);
      const discountArg = optionalInteger(args, "discountPercent", 0, 100);
      if (
        args.vatMode !== undefined &&
        (typeof args.vatMode !== "string" || !isOneOf(VAT_MODES, args.vatMode))
      ) {
        throw new Error(`Neplatný argument vatMode. Povolené hodnoty: ${VAT_MODES.join(", ")}.`);
      }
      if (args.roundToWhole !== undefined && typeof args.roundToWhole !== "boolean") {
        throw new Error("Argument roundToWhole musí být true nebo false.");
      }

      const normalizedItems = rawItems.map((raw, idx) => {
        const it = (raw ?? {}) as Record<string, unknown>;
        const label = `items[${idx}]`;
        const description = typeof it.description === "string" ? it.description.trim() : "";
        if (!description) throw new Error(`${label}: vyplňte description.`);
        if (
          typeof it.unitPriceCzk !== "number" ||
          !Number.isFinite(it.unitPriceCzk) ||
          it.unitPriceCzk < 0
        ) {
          throw new Error(`${label}: unitPriceCzk musí být nezáporné číslo.`);
        }
        if (
          it.quantity !== undefined &&
          (typeof it.quantity !== "number" || !Number.isFinite(it.quantity) || it.quantity <= 0)
        ) {
          throw new Error(`${label}: quantity musí být kladné číslo.`);
        }
        if (it.vatRate !== undefined && it.vatRate !== 0 && it.vatRate !== 12 && it.vatRate !== 21) {
          throw new Error(`${label}: vatRate musí být 0, 12 nebo 21.`);
        }
        const quantityMilli = Math.round(((it.quantity as number | undefined) ?? 1) * 1000);
        if (quantityMilli <= 0) throw new Error(`${label}: quantity je příliš malé.`);
        return {
          description,
          quantityMilli,
          unit: typeof it.unit === "string" && it.unit.trim() ? it.unit.trim() : "ks",
          unitPriceMinor: Math.round(it.unitPriceCzk * 100),
          vatRate: (it.vatRate as number | undefined) ?? company.defaultVatRate,
        };
      });

      const customerIco = typeof args.customerIco === "string" ? args.customerIco.trim() : "";
      let customer = {
        name: typeof args.customerName === "string" ? args.customerName.trim() : "",
        ico: customerIco,
        dic: "",
        vatPayer: false,
        street: "",
        city: "",
        zip: "",
        country: "Česká republika",
        email: typeof args.customerEmail === "string" ? args.customerEmail.trim() : "",
      };

      if (customerIco && !customer.name) {
        const ares = await lookupAresByIco(customerIco);
        customer = {
          name: ares.name,
          ico: ares.ico,
          dic: ares.dic,
          vatPayer: ares.vatPayer,
          street: ares.street,
          city: ares.city,
          zip: ares.zip,
          country: ares.country,
          email: customer.email,
        };
      }
      if (!customer.name) {
        throw new Error("Zadejte customerName nebo platné customerIco (pro načtení z ARES).");
      }

      const [bank] = await db
        .select()
        .from(bankAccounts)
        .where(eq(bankAccounts.companyId, company.id))
        .orderBy(desc(bankAccounts.isDefault), asc(bankAccounts.createdAt), asc(bankAccounts.id))
        .limit(1);

      const issueDate = today;
      const dueDays = dueDaysArg ?? company.defaultDueDays;
      const dueDate = addDaysIso(issueDate, dueDays);
      const vatMode: VatMode = !company.vatPayer
        ? "non_vat"
        : ((args.vatMode as VatMode | undefined) ?? "standard");
      const discountPercent = discountArg ?? 0;
      const roundToWhole =
        typeof args.roundToWhole === "boolean" ? args.roundToWhole : company.defaultRounding;
      // Ceny přicházejí v Kč (unitPriceCzk), proto je doklad vždy v CZK.
      const currency = "CZK";

      const totals = calculateInvoiceTotals({
        items: normalizedItems,
        vatMode,
        roundToWhole,
        discountPercent,
      });

      const iban = bank ? bank.iban || czechAccountToIban(bank.accountNumber, bank.bankCode) : "";
      const now = new Date().toISOString();
      const invoiceId = crypto.randomUUID();
      const status = action === "issue" ? "issued" : "draft";

      // Číslo, hlavička a položky v jedné transakci (E03/E04). Koncept dostává číslo stejně
      // jako ve webovém editoru — sloupec invoices.number je NOT NULL a unikátní ve firmě.
      const { number, spayd } = await db.transaction(async (tx) => {
        const allocated = await allocateDocumentNumber(tx, {
          companyId: company.id,
          docType: "invoice",
          issueDate,
        });
        const number = allocated.number;
        const [dup] = await tx
          .select({ id: invoices.id })
          .from(invoices)
          .where(and(eq(invoices.companyId, company.id), eq(invoices.number, number)));
        if (dup) {
          throw new NumberingError(
            `Doklad s číslem ${number} už existuje. Zkontrolujte číselnou řadu v nastavení.`,
            409,
          );
        }

        const vs = extractVariableSymbol(number);
        const spayd =
          iban && totals.totalMinor > 0
            ? buildSpayd({
                iban,
                amountMinor: totals.totalMinor,
                currency,
                dueDate,
                variableSymbol: vs,
                message: `Faktura ${number}`,
              })
            : "";

        await tx.insert(invoices).values({
          id: invoiceId,
          companyId: company.id,
          sequenceId: allocated.sequenceId,
          contactId: null,
          docType: "invoice",
          number,
          status,
          issueDate,
          duzp: issueDate,
          dueDate,
          paymentMethod: "bank_transfer",
          variableSymbol: vs,
          constantSymbol: "0308",
          orderNumber: "",
          discountPercent,
          currency,
          vatMode,
          roundToWhole,
          showQr: Boolean(iban),
          noteBefore: company.defaultNoteBefore,
          noteAfter:
            typeof args.noteAfter === "string"
              ? args.noteAfter
              : company.defaultNoteAfter || "Děkujeme za spolupráci.",
          supplierSnapshotJson: JSON.stringify({
            name: company.name,
            ico: company.ico,
            dic: company.dic,
            vatPayer: company.vatPayer,
            street: company.street,
            city: company.city,
            zip: company.zip,
            country: company.country,
            email: company.email,
            phone: company.phone,
            registryNote: company.registryNote,
          }),
          customerSnapshotJson: JSON.stringify(customer),
          bankSnapshotJson: JSON.stringify(
            bank
              ? {
                  label: bank.label,
                  accountNumber: bank.accountNumber,
                  iban,
                  swift: bank.swift,
                }
              : { label: "", accountNumber: "", iban: "", swift: "" },
          ),
          subtotalMinor: totals.subtotalMinor,
          vatTotalMinor: totals.vatTotalMinor,
          roundingMinor: totals.roundingMinor,
          totalMinor: totals.totalMinor,
          paidMinor: 0,
          spaydString: spayd,
          issuedAt: status === "issued" ? now : null,
          paidAt: null,
          createdAt: now,
          updatedAt: now,
        });

        await tx.insert(invoiceItems).values(
          normalizedItems.map((it, i) => {
            const calc = totals.items[i];
            return {
              id: crypto.randomUUID(),
              invoiceId,
              position: i,
              description: it.description,
              quantityMilli: it.quantityMilli,
              unit: it.unit,
              unitPriceMinor: it.unitPriceMinor,
              vatRate: calc.effectiveVatRate,
              subtotalMinor: calc.subtotalMinor,
              vatMinor: calc.vatMinor,
              totalMinor: calc.totalMinor,
            };
          }),
        );

        return { number, spayd };
      });

      return {
        id: invoiceId,
        number,
        status,
        currency,
        customerName: customer.name,
        issueDate,
        dueDate,
        totalCzk: totals.totalMinor / 100,
        formattedTotal: formatCzk(totals.totalMinor),
        spaydString: spayd,
        pdfPath: `/api/invoices/${invoiceId}/pdf`,
      };
    }

    case "record_payment": {
      const invoiceId = typeof args.invoiceId === "string" ? args.invoiceId : "";
      const number = typeof args.number === "string" ? args.number.trim() : "";
      if (!invoiceId && !number) {
        throw new Error("Zadejte invoiceId nebo number.");
      }

      // Částka: buď amount (+ currency, výchozí CZK), nebo amountCzk (= amount v CZK).
      if (args.amount !== undefined && args.amountCzk !== undefined) {
        throw new Error("Zadejte buď amount (s currency), nebo amountCzk — ne obojí.");
      }
      const rawAmount = args.amount !== undefined ? args.amount : args.amountCzk;
      if (typeof rawAmount !== "number" || !Number.isFinite(rawAmount) || rawAmount <= 0) {
        throw new Error("Částka úhrady (amount nebo amountCzk) musí být kladné číslo.");
      }
      const amountMinor = Math.round(rawAmount * 100);
      if (amountMinor <= 0 || Math.abs(rawAmount * 100 - amountMinor) > 1e-6) {
        throw new Error("Částka úhrady musí být kladná a mít nejvýše 2 desetinná místa.");
      }
      if (args.currency !== undefined && args.amountCzk !== undefined) {
        throw new Error("Argument currency patří k amount; amountCzk je vždy v CZK.");
      }
      if (args.currency !== undefined && typeof args.currency !== "string") {
        throw new Error("Argument currency musí být kód měny (např. CZK, EUR).");
      }
      const inputCurrency =
        typeof args.currency === "string" ? args.currency.trim().toUpperCase() : "CZK";

      let paidAt = today;
      if (args.paidAt !== undefined) {
        if (typeof args.paidAt !== "string" || !isRealIsoDate(args.paidAt)) {
          throw new Error("Argument paidAt musí být platné datum ve tvaru YYYY-MM-DD.");
        }
        if (args.paidAt > today) {
          throw new Error(`Datum úhrady nesmí být v budoucnosti (dnes je ${today}).`);
        }
        paidAt = args.paidAt;
      }

      let method: (typeof PAYMENT_METHODS)[number] = "bank_transfer";
      if (args.method !== undefined) {
        if (typeof args.method !== "string" || !isOneOf(PAYMENT_METHODS, args.method)) {
          throw new Error(
            `Neplatný argument method. Povolené hodnoty: ${PAYMENT_METHODS.join(", ")}.`,
          );
        }
        method = args.method;
      }
      if (args.note !== undefined && typeof args.note !== "string") {
        throw new Error("Argument note musí být text.");
      }

      const now = new Date().toISOString();
      const paymentId = crypto.randomUUID();

      // Zámek faktury (FOR UPDATE) brání souběžnému přeplacení; vše v jedné transakci.
      const outcome = await db.transaction(async (tx) => {
        const [inv] = await tx
          .select()
          .from(invoices)
          .where(
            and(
              eq(invoices.companyId, company.id),
              invoiceId ? eq(invoices.id, invoiceId) : eq(invoices.number, number),
            ),
          )
          .for("update");
        if (!inv) throw new Error("Faktura nebyla nalezena.");
        if (inv.status !== "issued") {
          throw new Error("Úhradu lze zapsat pouze k vystavené faktuře.");
        }
        if (inv.docType === "quote" || inv.totalMinor <= 0) {
          throw new Error("K tomuto dokladu nelze zapsat úhradu.");
        }
        if (inputCurrency !== inv.currency) {
          throw new Error(
            `Faktura ${inv.number} je v měně ${inv.currency}, částka byla zadána v ${inputCurrency}. Zadejte amount a currency: "${inv.currency}".`,
          );
        }

        const remainingMinor = Math.max(0, inv.totalMinor - inv.paidMinor);
        if (remainingMinor <= 0) {
          throw new Error(`Faktura ${inv.number} je již plně uhrazena.`);
        }
        if (amountMinor > remainingMinor) {
          throw new Error(
            `Částka ${formatCzk(amountMinor, { currency: inv.currency })} převyšuje zbývající dlužnou částku ${formatCzk(remainingMinor, { currency: inv.currency })}.`,
          );
        }

        await tx.insert(payments).values({
          id: paymentId,
          companyId: company.id,
          amountMinor,
          currency: inv.currency,
          paidAt,
          method,
          variableSymbol: inv.variableSymbol,
          note: typeof args.note === "string" ? args.note : "Zapsáno přes MCP",
          createdAt: now,
        });
        await tx.insert(paymentAllocations).values({
          id: crypto.randomUUID(),
          paymentId,
          invoiceId: inv.id,
          amountMinor,
          createdAt: now,
        });

        const allocs = await tx
          .select({ amountMinor: paymentAllocations.amountMinor, paidAt: payments.paidAt })
          .from(paymentAllocations)
          .innerJoin(payments, eq(paymentAllocations.paymentId, payments.id))
          .where(eq(paymentAllocations.invoiceId, inv.id));

        const paidMinor = allocs.reduce((a, x) => a + x.amountMinor, 0);
        const latestPaidAt = allocs.map((x) => x.paidAt).sort().at(-1) ?? paidAt;

        await tx
          .update(invoices)
          .set({ paidMinor, paidAt: latestPaidAt, updatedAt: now })
          .where(eq(invoices.id, inv.id));

        return { inv, paidMinor, latestPaidAt };
      });

      const { inv, paidMinor, latestPaidAt } = outcome;
      const derived = deriveInvoiceStatus(
        { ...inv, paidMinor, paidAt: latestPaidAt },
        today,
      );

      return {
        ok: true,
        paymentId,
        invoiceNumber: inv.number,
        currency: inv.currency,
        paidAmount: paidMinor / 100,
        remainingAmount: derived.remainingMinor / 100,
        paidCzk: paidMinor / 100,
        remainingCzk: derived.remainingMinor / 100,
        status: derived.derived,
        statusLabel: derived.label,
      };
    }

    case "list_contacts": {
      const search = typeof args.search === "string" ? args.search.trim().toLowerCase() : "";
      const list = await db
        .select()
        .from(contacts)
        .where(eq(contacts.companyId, company.id))
        .orderBy(asc(contacts.name));

      const filtered = list
        .filter((c) => {
          if (!search) return true;
          return c.name.toLowerCase().includes(search) || c.ico.includes(search);
        })
        .map((c) => ({
          id: c.id,
          name: c.name,
          ico: c.ico,
          dic: c.dic,
          vatPayer: c.vatPayer,
          street: c.street,
          city: c.city,
          zip: c.zip,
          email: c.email,
        }));

      return { count: filtered.length, contacts: filtered };
    }

    case "lookup_ares": {
      const ico = typeof args.ico === "string" ? args.ico : "";
      return await lookupAresByIco(ico);
    }

    default:
      throw new Error(`Neznámý MCP nástroj: ${name}`);
  }
}

export interface McpRequestOptions {
  /** Nástroje, které smí volající použít (OAuth scopes). Bez omezení = API klíč s plným přístupem. */
  allowedTools?: ReadonlySet<string>;
}

export async function handleMcpJsonRpc(
  company: Company,
  body: Record<string, unknown>,
  options: McpRequestOptions = {},
): Promise<Record<string, unknown> | null> {
  const isAllowed = (name: string) => !options.allowedTools || options.allowedTools.has(name);
  const id = body.id ?? null;
  const method = typeof body.method === "string" ? body.method : "";
  const params = (body.params ?? {}) as Record<string, unknown>;

  if (method === "notifications/initialized") {
    return null;
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: {
          name: "manymi-mcp",
          version: "1.0.0",
        },
      },
    };
  }

  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: { tools: MCP_TOOLS.filter((tool) => isAllowed(tool.name)) },
    };
  }

  if (method === "tools/call") {
    const toolName = typeof params.name === "string" ? params.name : "";
    const toolArgs = (params.arguments ?? {}) as Record<string, unknown>;
    if (!isAllowed(toolName)) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: `Nástroj ${toolName} vyžaduje oprávnění k zápisu (manymi:write). Připojte asistenta znovu a povolte vystavování faktur.`,
            },
          ],
        },
      };
    }
    const result = await callMcpTool(company, toolName, toolArgs);
    return { jsonrpc: "2.0", id, result };
  }

  return {
    jsonrpc: "2.0",
    id,
    error: {
      code: -32601,
      message: `Method not found: ${method}`,
    },
  };
}
