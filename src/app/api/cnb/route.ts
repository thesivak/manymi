import { NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { CnbRateError, getCnbExchangeRates } from "@/lib/domain/cnb";
import { isRealIsoDate } from "@/lib/domain/czech";

export async function GET(req: Request) {
  if (!(await getAuthContext())) {
    return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  }

  const url = new URL(req.url);
  const dateParam = url.searchParams.get("date")?.trim() || undefined;
  if (dateParam && !isRealIsoDate(dateParam)) {
    return NextResponse.json(
      { error: "Neplatné datum pro kurzovní lístek ČNB (očekáváno YYYY-MM-DD)." },
      { status: 400 },
    );
  }

  try {
    const data = await getCnbExchangeRates(dateParam);
    return NextResponse.json(data, {
      headers: { "Cache-Control": "private, max-age=1800" },
    });
  } catch (err) {
    if (err instanceof CnbRateError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json(
      { error: "Nepodařilo se načíst kurzovní lístek ČNB." },
      { status: 502 },
    );
  }
}
