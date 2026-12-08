import { NextRequest, NextResponse } from "next/server";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { contacts } from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import { requireWriteAccess } from "@/lib/permissions";
import { isCzechDic, normalizeDic, validateDic } from "@/lib/domain/czech";
import {
  isBankAccountPublished,
  verifyAdisCzDic,
  verifyEuViesVatId,
} from "@/lib/domain/adis-vies";

export async function POST(req: NextRequest) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel" }, { status: 401 });

  let body: Record<string, unknown>;
  try {
    const raw = await req.json();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return NextResponse.json({ error: "Neplatné JSON tělo požadavku." }, { status: 400 });
    }
    body = raw as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Neplatné JSON tělo požadavku." }, { status: 400 });
  }

  const rawDic = typeof body.dic === "string" ? normalizeDic(body.dic) : "";
  const contactId = typeof body.contactId === "string" ? body.contactId.trim() : "";
  const bankAccount = typeof body.bankAccount === "string" ? body.bankAccount.trim() : "";

  if (!rawDic || !validateDic(rawDic)) {
    return NextResponse.json(
      { error: "Zadejte platné DIČ / EU VAT ID (např. CZ27082440 nebo DE123456789)." },
      { status: 400 },
    );
  }

  const company = ctx.activeCompany;
  const [adis, vies] = await Promise.all([
    isCzechDic(rawDic) ? verifyAdisCzDic(rawDic) : Promise.resolve(null),
    verifyEuViesVatId(rawDic, company.dic || undefined),
  ]);

  const bankAccountPublished =
    adis?.checked && adis.isVatPayer && bankAccount
      ? isBankAccountPublished(bankAccount, adis.publishedAccounts)
      : null;

  const warnings: string[] = [];
  if (adis?.checked && adis.unreliable) {
    warnings.push(
      `Subjekt ${rawDic} je veden v registru ADIS jako NESPOLEHLIVÝ PLÁTCE DPH (§ 109 ZDPH — riziko ručení za nezaplacenou daň).`,
    );
  }
  if (bankAccountPublished === false) {
    warnings.push(
      `Účet ${bankAccount} není zveřejněn v registru plátců DPH (ADIS) u ${rawDic} — při platbě nad 540 000 Kč hrozí ručení za DPH dle § 109 odst. 2 písm. c) ZDPH.`,
    );
  }
  if (vies?.checked && vies.valid === false) {
    warnings.push(`DIČ / VAT ID ${rawDic} není v systému EU VIES vedeno jako platné pro přeshraniční plnění.`);
  }

  // Pokud je předán contactId a uživatel má právo zápisu, uložíme výsledek ověření ke kontaktu
  // pouze tehdy, když normalizované DIČ kontaktu odpovídá ověřovanému DIČ.
  if (contactId) {
    const denied = requireWriteAccess(ctx);
    if (!denied) {
      const [existingContact] = await db
        .select({ id: contacts.id, dic: contacts.dic })
        .from(contacts)
        .where(and(eq(contacts.id, contactId), eq(contacts.companyId, company.id)));
      const contactNormDic = normalizeDic(existingContact?.dic ?? "");
      // Ukládáme výhradně při přesné shodě neprázdného DIČ kontaktu a atomickým WHERE predikátem
      // bráníme přepsání nově upraveného DIČ zastaralým výsledkem ověření.
      if (existingContact && contactNormDic && contactNormDic === rawDic) {
        const updatePayload: Record<string, unknown> = {
          updatedAt: new Date().toISOString(),
        };
        if (adis?.checked) {
          updatePayload.adisVerifiedAt = adis.verifiedAt;
          updatePayload.unreliableVatPayer = Boolean(adis.unreliable);
          updatePayload.publishedBankAccountsJson = JSON.stringify(adis.publishedAccounts);
        }
        if (vies?.checked) {
          if (vies.valid) {
            updatePayload.viesVerifiedAt = vies.verifiedAt;
            updatePayload.viesConsultationNumber = vies.consultationNumber ?? "";
          } else {
            updatePayload.viesVerifiedAt = null;
            updatePayload.viesConsultationNumber = "";
          }
        }
        await db
          .update(contacts)
          .set(updatePayload)
          .where(
            and(
              eq(contacts.id, contactId),
              eq(contacts.companyId, company.id),
              sql`UPPER(REGEXP_REPLACE(${contacts.dic}, '[[:space:]./-]+', '', 'g')) = ${rawDic}`,
            ),
          );
      }
    }
  }

  return NextResponse.json({
    dic: rawDic,
    adis,
    vies,
    bankAccountPublished,
    warnings,
  });
}
