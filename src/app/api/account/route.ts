import { NextResponse } from "next/server";
import { deleteAccount } from "@/lib/account";
import { getSessionUser } from "@/lib/auth";

const ACCOUNT_DELETE_CONFIRMATION = "SMAZAT";

export async function DELETE(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });

  const body = (await req.json().catch(() => ({}))) as { confirm?: string };
  if (body.confirm !== ACCOUNT_DELETE_CONFIRMATION) {
    return NextResponse.json(
      { error: `Pro potvrzení napište ${ACCOUNT_DELETE_CONFIRMATION}.` },
      { status: 400 },
    );
  }

  const plan = await deleteAccount(user.id);
  return NextResponse.json({
    ok: true,
    deletedCompanies: plan.companiesToDelete.length,
    leftCompanies: plan.companiesToLeave.length,
  });
}
