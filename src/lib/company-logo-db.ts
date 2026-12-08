import { eq } from "drizzle-orm";
import { db } from "@/db";
import { companyLogos } from "@/db/schema";
import { detectLogoMime, type CompanyLogo } from "./company-logo";

/** Načte logo firmy pro PDF; při chybě nebo chybějícím logu vrací null (PDF se vykreslí bez něj). */
export async function loadCompanyLogo(companyId: string): Promise<CompanyLogo | null> {
  try {
    const [row] = await db
      .select({ mimeType: companyLogos.mimeType, contentBase64: companyLogos.contentBase64 })
      .from(companyLogos)
      .where(eq(companyLogos.companyId, companyId));
    if (!row) return null;
    const data = Buffer.from(row.contentBase64, "base64");
    const mimeType = detectLogoMime(data);
    return mimeType ? { data, mimeType } : null;
  } catch {
    return null;
  }
}
