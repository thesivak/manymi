import { NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import {
  manymiImportBundleSchema,
  summarizeImportBundle,
} from "@/lib/import/bundle";
import { fetchBundleFromIdokladApi } from "@/lib/import/idoklad-api";
import {
  buildBundleFromFiles,
  type FileImportCompanyOverride,
  type UploadedImportFile,
} from "@/lib/import/idoklad-files";

export const maxDuration = 300;

const MAX_TOTAL_BYTES = 25 * 1024 * 1024; // 25 MB

export async function POST(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) {
    return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  }

  try {
    const contentType = req.headers.get("content-type") ?? "";

    // 1. Multipart file upload (works for ALL iDoklad pricing plans — Zdarma, Základní, Oblíbený, Prémiový)
    if (contentType.includes("multipart/form-data")) {
      const form = await req.formData();
      const rawFiles = form.getAll("files");
      const uploaded: UploadedImportFile[] = [];
      let totalBytes = 0;

      for (const entry of rawFiles) {
        if (entry instanceof File && entry.size > 0) {
          totalBytes += entry.size;
          if (totalBytes > MAX_TOTAL_BYTES) {
            return NextResponse.json(
              { error: "Celková velikost nahraných souborů překračuje limit 25 MB." },
              { status: 400 },
            );
          }
          const buf = new Uint8Array(await entry.arrayBuffer());
          uploaded.push({ name: entry.name, bytes: buf });
        }
      }

      if (uploaded.length === 0) {
        return NextResponse.json(
          { error: "Vyberte alespoň jeden soubor (.zip, .xml, .isdoc, .xlsx, .csv nebo .json)." },
          { status: 400 },
        );
      }

      const override: FileImportCompanyOverride = {
        name: String(form.get("companyName") ?? "").trim() || undefined,
        ico: String(form.get("companyIco") ?? "").trim() || undefined,
        dic: String(form.get("companyDic") ?? "").trim() || undefined,
        street: String(form.get("street") ?? "").trim() || undefined,
        city: String(form.get("city") ?? "").trim() || undefined,
        zip: String(form.get("zip") ?? "").trim() || undefined,
        email: String(form.get("email") ?? "").trim() || undefined,
      };
      const vatModeRaw = String(form.get("vatPeriod") ?? "").trim();
      if (vatModeRaw === "none") {
        override.vatPayer = false;
        override.vatPeriod = "none";
      } else if (vatModeRaw === "monthly" || vatModeRaw === "quarterly") {
        override.vatPayer = true;
        override.vatPeriod = vatModeRaw;
      }

      const bundle = buildBundleFromFiles(uploaded, override);
      const summary = summarizeImportBundle(bundle);
      return NextResponse.json({ ok: true, summary, bundle });
    }

    // 2. JSON payload: iDoklad API v3 credentials OR pre-built ManymiImportBundle
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) {
      return NextResponse.json({ error: "Neplatný požadavek." }, { status: 400 });
    }

    if (body.source === "api") {
      const clientId = typeof body.clientId === "string" ? body.clientId.trim() : "";
      const clientSecret = typeof body.clientSecret === "string" ? body.clientSecret.trim() : "";
      if (!clientId || !clientSecret) {
        return NextResponse.json(
          { error: "Zadejte Client ID i Client Secret z iDokladu (Nastavení → Aplikace → API)." },
          { status: 400 },
        );
      }

      const bundle = await fetchBundleFromIdokladApi(
        { clientId, clientSecret },
        {
          includePurchases: body.includePurchases !== false,
          includeBankStatements: body.includeBankStatements !== false,
          includeCash: body.includeCash !== false,
        },
      );
      const summary = summarizeImportBundle(bundle);
      return NextResponse.json({ ok: true, summary, bundle });
    }

    if (body.source === "bundle" && body.bundle) {
      const parsed = manymiImportBundleSchema.safeParse(body.bundle);
      if (!parsed.success) {
        return NextResponse.json(
          { error: "Neplatný formát importního balíčku." },
          { status: 400 },
        );
      }
      const summary = summarizeImportBundle(parsed.data);
      return NextResponse.json({ ok: true, summary, bundle: parsed.data });
    }

    return NextResponse.json({ error: "Nepodporovaný režim náhledu importu." }, { status: 400 });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Nepodařilo se připravit náhled importu.";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
