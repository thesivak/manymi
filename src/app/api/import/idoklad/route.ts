import { NextResponse } from "next/server";
import { z } from "zod";
import { getAuthContext } from "@/lib/auth";
import { manymiImportBundleSchema } from "@/lib/import/bundle";
import { fetchBundleFromIdokladApi } from "@/lib/import/idoklad-api";
import { executeImportBundle, ImportForbiddenError } from "@/lib/import/runner";
import { requireOwner } from "@/lib/permissions";

export const maxDuration = 300;

const importOptionsSchema = z.object({
  targetMode: z.enum(["new_company", "existing_company"]).default("new_company"),
  existingCompanyId: z.string().optional(),
  companyNameOverride: z.string().optional(),
  importBankAccounts: z.boolean().optional().default(true),
  importSequences: z.boolean().optional().default(true),
  importContacts: z.boolean().optional().default(true),
  importCatalog: z.boolean().optional().default(true),
  importInvoices: z.boolean().optional().default(true),
  importRecurring: z.boolean().optional().default(true),
  importPayments: z.boolean().optional().default(true),
  importPurchases: z.boolean().optional().default(true),
  importBankTransactions: z.boolean().optional().default(true),
  importCash: z.boolean().optional().default(true),
  selectedRecurringExternalIds: z.array(z.string()).optional(),
});

export async function POST(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) {
    return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  }

  try {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) {
      return NextResponse.json({ error: "Neplatný požadavek." }, { status: 400 });
    }

    const parsedOpts = importOptionsSchema.safeParse(body.options ?? {});
    if (!parsedOpts.success) {
      return NextResponse.json(
        { error: parsedOpts.error.issues[0]?.message ?? "Neplatné nastavení importu." },
        { status: 400 },
      );
    }

    // Import do existující firmy smí jen vlastník (runner ověřuje roli i pro jinou než aktivní firmu).
    // Založení nové firmy importem je povoleno všem přihlášeným uživatelům.
    if (parsedOpts.data.targetMode === "existing_company") {
      const targetId = parsedOpts.data.existingCompanyId ?? ctx.activeCompany.id;
      if (targetId === ctx.activeCompany.id) {
        const forbidden = requireOwner(
          ctx,
          "Importovat do existující firmy může pouze její vlastník.",
        );
        if (forbidden) return forbidden;
      }
    }

    let bundle;
    if (body.bundle) {
      const parsedBundle = manymiImportBundleSchema.safeParse(body.bundle);
      if (!parsedBundle.success) {
        return NextResponse.json(
          { error: `Neplatný importní balíček: ${parsedBundle.error.issues[0]?.message ?? ""}` },
          { status: 400 },
        );
      }
      bundle = parsedBundle.data;
    } else if (body.source === "api") {
      const clientId = typeof body.clientId === "string" ? body.clientId.trim() : "";
      const clientSecret = typeof body.clientSecret === "string" ? body.clientSecret.trim() : "";
      if (!clientId || !clientSecret) {
        return NextResponse.json(
          { error: "Chybí Client ID nebo Client Secret." },
          { status: 400 },
        );
      }
      bundle = await fetchBundleFromIdokladApi({ clientId, clientSecret });
    } else {
      return NextResponse.json(
        { error: "Chybí data pro import (bundle nebo API přihlašovací údaje)." },
        { status: 400 },
      );
    }

    const report = await executeImportBundle({
      bundle,
      userId: ctx.userId,
      userEmail: ctx.userEmail,
      options: {
        ...parsedOpts.data,
        existingCompanyId:
          parsedOpts.data.targetMode === "existing_company"
            ? (parsedOpts.data.existingCompanyId ?? ctx.activeCompany.id)
            : undefined,
      },
    });

    return NextResponse.json({ ok: true, report }, { status: 201 });
  } catch (err) {
    if (err instanceof ImportForbiddenError) {
      return NextResponse.json({ error: err.message }, { status: 403 });
    }
    const message = err instanceof Error ? err.message : "Import z iDokladu se nezdařil.";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
