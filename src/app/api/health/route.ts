import { NextResponse } from "next/server";

// Levná liveness sonda: nesahá na databázi a nezveřejňuje konfiguraci (audit N15).
export function GET() {
  return NextResponse.json(
    { ok: true, timestamp: new Date().toISOString() },
    { headers: { "Cache-Control": "no-store" } },
  );
}
