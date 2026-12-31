import type { ConfirmOptions } from "@/components/ui/confirm-dialog";

export interface AccountingExportRequest {
  format: "pohoda" | "csv" | "vat-lines";
  dateField?: "duzp" | "issueDate";
  scope?: "sales" | "all";
  /** Označí doklady jako předané účetní (zamkne storno). */
  markExported?: boolean;
}

const FALLBACK_NAMES = {
  pohoda: "manymi-pohoda-export.xml",
  csv: "manymi-faktury.csv",
  "vat-lines": "manymi-cleneni-dph.csv",
} as const;

function requestExport(req: AccountingExportRequest, allowUnmapped: boolean): Promise<Response> {
  if (req.markExported) {
    return fetch("/api/exports", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "export", ...req, allowUnmapped }),
    });
  }
  const params = new URLSearchParams({ format: req.format });
  if (req.dateField) params.set("dateField", req.dateField);
  if (req.scope) params.set("scope", req.scope);
  if (allowUnmapped) params.set("allowUnmapped", "1");
  return fetch(`/api/exports?${params}`);
}

/**
 * Stáhne účetní export. Když některé členění DPH nemá zkratku POHODY, nechá uživatele rozhodnout,
 * jestli stáhnout XML bez něj. Vrací false, když si to rozmyslí; chybu vyhodí s hláškou serveru.
 */
export async function downloadAccountingExport(
  req: AccountingExportRequest,
  confirm: (options: ConfirmOptions) => Promise<boolean>,
): Promise<boolean> {
  let res = await requestExport(req, false);
  if (!res.ok) {
    const json = (await res.json().catch(() => ({}))) as {
      error?: string;
      code?: string;
      lines?: Array<{ number: string; code: string }>;
    };
    if (json.code !== "pohoda_vat_unmapped") throw new Error(json.error ?? "Export se nepodařilo vytvořit.");
    const lines = json.lines ?? [];
    const shown = lines.slice(0, 5).map((l) => `${l.number} (${l.code})`).join(", ");
    const proceed = await confirm({
      title: "Některé členění DPH nemá zkratku pro POHODU",
      description: `${shown}${lines.length > 5 ? ` a další (${lines.length - 5})` : ""}. Zkratky doplníte v Nastavení, záložka Export. Bez nich se u těchto položek členění do XML nezapíše a použije se nastavení v POHODĚ nebo podle režimu dokladu.`,
      confirmLabel: "Stáhnout i tak",
    });
    if (!proceed) return false;
    res = await requestExport(req, true);
    if (!res.ok) {
      const retry = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(retry.error ?? "Export se nepodařilo vytvořit.");
    }
  }
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = FALLBACK_NAMES[req.format];
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  return true;
}
