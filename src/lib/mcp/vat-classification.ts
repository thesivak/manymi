import type { Company } from "@/db/schema";
import { normalizeCompanyVatStatus } from "@/lib/domain/tax";
import { usesVatClassification, validateVatClassification } from "@/lib/domain/vat-classification";

/** Členění DPH prodejní položky z argumentu nástroje; null = určit podle daňového režimu. */
export function parseSalesVatClassification(
  company: Pick<Company, "vatStatus" | "vatPayer">,
  raw: unknown,
  label: string,
): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string" || !raw.trim()) throw new Error(`${label}: vatClassification musí být kód členění DPH.`);
  if (!usesVatClassification(normalizeCompanyVatStatus(company.vatStatus, company.vatPayer))) {
    throw new Error(`${label}: firma je neplátce DPH, členění DPH (vatClassification) se u ní neeviduje. Vynechte ho.`);
  }
  const code = raw.trim();
  const error = validateVatClassification("sale", code);
  if (error) throw new Error(`${label}: ${error}`);
  return code;
}
