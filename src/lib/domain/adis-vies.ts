/**
 * Ověření plátců DPH a nespolehlivosti dle českého i evropského práva:
 * - MFČR ADIS Registr plátců DPH (nespolehlivý plátce + zveřejněné účty dle § 109 ZDPH)
 * - EU VIES (ověření platnosti DIČ/VAT ID v rámci všech 27 států EU pro § 9 / § 64 ZDPH)
 *
 * Všechna externí volání jsou neblokující (krátký timeout, jasné rozlišení mezi
 * „neplatné/nespolehlivé“ a „registr je dočasně nedostupný“).
 */

import { XMLParser } from "fast-xml-parser";
import { czechAccountToIban, EU_COUNTRY_CODES, isCzechDic, validateDic } from "./czech";

const ADIS_ENDPOINT =
  "https://adisrws.mfcr.cz/dpr/axis2/services/rozhraniCRPDPH.rozhraniCRPDPHSOAP";
const VIES_ENDPOINT = "https://ec.europa.eu/taxation_customs/vies/rest-api/check-vat-number";

export interface AdisVerificationResult {
  checked: boolean;
  dic: string;
  isVatPayer: boolean | null;
  unreliable: boolean | null;
  publishedAccounts: string[];
  verifiedAt: string;
  error?: string;
}

export interface ViesVerificationResult {
  checked: boolean;
  dic: string;
  valid: boolean | null;
  name?: string;
  address?: string;
  consultationNumber?: string;
  verifiedAt: string;
  error?: string;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function normalizeAccountForComparison(raw: string): string {
  return raw.replace(/\s+/g, "").replace(/^0+/, "").toUpperCase();
}

/**
 * Zkontroluje, zda zadaný bankovní účet (české číslo s kódem banky nebo IBAN) figuruje
 * mezi zveřejněnými účty plátce v registru ADIS (§ 109 odst. 2 písm. c) ZDPH).
 */
export function isBankAccountPublished(
  account: string,
  publishedAccounts: readonly string[],
): boolean {
  const norm = normalizeAccountForComparison(account);
  if (!norm) return true;
  const inputIban = norm.startsWith("CZ") ? norm : normalizeAccountForComparison(czechAccountToIban(account));
  for (const pub of publishedAccounts) {
    const pubNorm = normalizeAccountForComparison(pub);
    if (pubNorm === norm) return true;
    const pubIban = pubNorm.startsWith("CZ") ? pubNorm : normalizeAccountForComparison(czechAccountToIban(pub));
    if (inputIban && pubIban && inputIban === pubIban) return true;
  }
  return false;
}

/** Parsuje SOAP odpověď MFČR ADIS (`getStatusNespolehlivyPlatceRozsirenyResponse`). */
export function parseAdisSoapXml(xml: string, dic: string, nowIso = new Date().toISOString()): AdisVerificationResult {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    removeNSPrefix: true,
    parseTagValue: false,
  });
  const parsed = parser.parse(xml) as Record<string, unknown>;
  const envelope = (parsed.Envelope ?? parsed) as Record<string, unknown>;
  const body = (envelope.Body ?? {}) as Record<string, unknown>;

  if (body.Fault) {
    const fault = body.Fault as Record<string, unknown>;
    return {
      checked: false,
      dic,
      isVatPayer: null,
      unreliable: null,
      publishedAccounts: [],
      verifiedAt: nowIso,
      error: `ADIS SOAP Fault: ${String(fault.faultstring ?? fault.Reason ?? "neznámá chyba")}`,
    };
  }

  const resp = (body.StatusNespolehlivyPlatceRozsirenyResponse ??
    body.StatusNespolehlivyPlatceResponse) as Record<string, unknown> | undefined;
  if (!resp || typeof resp !== "object") {
    return {
      checked: false,
      dic,
      isVatPayer: null,
      unreliable: null,
      publishedAccounts: [],
      verifiedAt: nowIso,
      error: "ADIS vrátil neočekávanou odpověď (služba je pravděpodobně dočasně nedostupná).",
    };
  }

  const statusObj = (resp.status ?? {}) as Record<string, unknown>;
  const statusCode = String(statusObj["@_statusCode"] ?? "0");
  if (statusCode !== "0" && statusCode !== "") {
    return {
      checked: false,
      dic,
      isVatPayer: null,
      unreliable: null,
      publishedAccounts: [],
      verifiedAt: nowIso,
      error: String(statusObj["@_statusText"] ?? `ADIS chyba (kód ${statusCode}).`),
    };
  }

  const rawPlatce = resp.statusPlatceDPH;
  const platce = (Array.isArray(rawPlatce) ? rawPlatce[0] : rawPlatce) as
    | Record<string, unknown>
    | undefined;
  if (!platce) {
    return {
      checked: true,
      dic,
      isVatPayer: false,
      unreliable: false,
      publishedAccounts: [],
      verifiedAt: nowIso,
    };
  }

  const unreliableFlag = String(platce["@_nespolehlivyPlatce"] ?? "").toUpperCase();
  if (unreliableFlag === "NENALEZEN") {
    return {
      checked: true,
      dic,
      isVatPayer: false,
      unreliable: false,
      publishedAccounts: [],
      verifiedAt: nowIso,
    };
  }

  const publishedAccounts: string[] = [];
  const zverejnene = (platce.zverejneneUcty ?? {}) as Record<string, unknown>;
  const rawUcty = zverejnene.ucet;
  const uctyList = Array.isArray(rawUcty) ? rawUcty : rawUcty ? [rawUcty] : [];
  for (const u of uctyList) {
    const rec = u as Record<string, unknown>;
    if (rec["@_datumZverejneniUkonceni"]) continue; // ukončený účet už není zveřejněný
    // Živé MFČR ADIS vrací <standardniUcet .../> a <nestandardniUcet .../> (podporujeme i starší tvary).
    const std = (rec.standardniUcet ?? rec.standardni) as Record<string, unknown> | undefined;
    if (std) {
      const predcisli = String(std["@_predcisli"] ?? "").trim();
      const cislo = String(std["@_cislo"] ?? "").trim();
      const kodBanky = String(std["@_kodBanky"] ?? "").trim();
      if (cislo && kodBanky) {
        publishedAccounts.push(predcisli ? `${predcisli}-${cislo}/${kodBanky}` : `${cislo}/${kodBanky}`);
      }
    }
    const nestd = (rec.nestandardniUcet ?? rec.nestandardni) as Record<string, unknown> | undefined;
    if (nestd) {
      const cislo = String(nestd["@_cislo"] ?? "").trim();
      if (cislo) publishedAccounts.push(cislo);
    }
  }

  return {
    checked: true,
    dic,
    isVatPayer: true,
    unreliable: unreliableFlag === "ANO",
    publishedAccounts,
    verifiedAt: nowIso,
  };
}

/** Ověří české DIČ proti živému MFČR ADIS registru plátců DPH. */
export async function verifyAdisCzDic(
  rawDic: string,
  timeoutMs = 7000,
): Promise<AdisVerificationResult> {
  const dic = rawDic.replace(/\s+/g, "").toUpperCase();
  const nowIso = new Date().toISOString();
  if (!isCzechDic(dic)) {
    return {
      checked: false,
      dic,
      isVatPayer: null,
      unreliable: null,
      publishedAccounts: [],
      verifiedAt: nowIso,
      error: "ADIS ověřuje pouze platná česká DIČ (CZ + 8–10 číslic).",
    };
  }

  const soapBody = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:dpr="http://adis.mfcr.cz/rozhraniCRPDPH/">
  <soapenv:Header/>
  <soapenv:Body>
    <dpr:StatusNespolehlivyPlatceRozsirenyRequest>
      <dpr:dic>${escapeXml(dic.slice(2))}</dpr:dic>
    </dpr:StatusNespolehlivyPlatceRozsirenyRequest>
  </soapenv:Body>
</soapenv:Envelope>`;

  try {
    const res = await fetch(ADIS_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "text/xml; charset=utf-8",
        SOAPAction: "",
      },
      body: soapBody,
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });
    if (!res.ok) {
      return {
        checked: false,
        dic,
        isVatPayer: null,
        unreliable: null,
        publishedAccounts: [],
        verifiedAt: nowIso,
        error: `ADIS MFČR vrátil HTTP ${res.status}.`,
      };
    }
    const xml = await res.text();
    return parseAdisSoapXml(xml, dic, nowIso);
  } catch (err) {
    return {
      checked: false,
      dic,
      isVatPayer: null,
      unreliable: null,
      publishedAccounts: [],
      verifiedAt: nowIso,
      error:
        err instanceof Error
          ? `Registr ADIS MFČR je dočasně nedostupný (${err.message}).`
          : "Registr ADIS MFČR je dočasně nedostupný.",
    };
  }
}

/** Ověří evropské DIČ / VAT ID proti živému REST API Evropské komise (VIES). */
export async function verifyEuViesVatId(
  rawDic: string,
  requesterDic?: string,
  timeoutMs = 7000,
): Promise<ViesVerificationResult> {
  const dic = rawDic.replace(/\s+/g, "").toUpperCase();
  const nowIso = new Date().toISOString();
  const countryCode = dic.slice(0, 2);
  if (!dic || !EU_COUNTRY_CODES.has(countryCode) || !validateDic(dic)) {
    return {
      checked: false,
      dic,
      valid: null,
      verifiedAt: nowIso,
      error: "EU VIES ověřuje pouze platné unijní DIČ / VAT ID členských států EU.",
    };
  }

  const vatNumber = dic.slice(2);
  const payload: Record<string, string> = { countryCode, vatNumber };
  const cleanReq = requesterDic?.replace(/\s+/g, "").toUpperCase() ?? "";
  if (cleanReq.length >= 4 && validateDic(cleanReq)) {
    payload.requesterMemberStateCode = cleanReq.slice(0, 2);
    payload.requesterNumber = cleanReq.slice(2);
  }

  try {
    const res = await fetch(VIES_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });
    if (!res.ok) {
      return {
        checked: false,
        dic,
        valid: null,
        verifiedAt: nowIso,
        error: `EU VIES vrátil HTTP ${res.status}.`,
      };
    }
    const data = (await res.json()) as {
      valid?: boolean;
      name?: string;
      address?: string;
      requestIdentifier?: string;
      userError?: string;
    };
    const ue = String(data.userError ?? "").toUpperCase();
    // VIES vrací při výpadku členského státu { valid: false, userError: "MS_UNAVAILABLE" / "TIMEOUT" / ... }
    if (ue && ue !== "VALID" && ue !== "INVALID") {
      return {
        checked: false,
        dic,
        valid: null,
        verifiedAt: nowIso,
        error: `EU VIES dočasně nedostupný (${ue}).`,
      };
    }
    return {
      checked: true,
      dic,
      valid: Boolean(data.valid),
      name: data.name && data.name !== "---" ? data.name : undefined,
      address: data.address && data.address !== "---" ? data.address : undefined,
      consultationNumber: data.requestIdentifier || undefined,
      verifiedAt: nowIso,
    };
  } catch (err) {
    return {
      checked: false,
      dic,
      valid: null,
      verifiedAt: nowIso,
      error:
        err instanceof Error
          ? `EU VIES je dočasně nedostupný (${err.message}).`
          : "EU VIES je dočasně nedostupný.",
    };
  }
}
