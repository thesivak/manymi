import { NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { getCnbExchangeRates } from "@/lib/domain/cnb";

export async function GET() {
  if (!(await getAuthContext())) {
    return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  }
  const data = await getCnbExchangeRates();
  return NextResponse.json(data, {
    headers: { "Cache-Control": "private, max-age=3600" },
  });
}
