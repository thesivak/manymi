import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";
import { db, ensureDatabaseReady } from "@/db";
import { waitlistEntries } from "@/db/schema";
import { isOperatorAdmin } from "@/lib/access-db";
import { getSessionUser } from "@/lib/auth";
import { listWaitlist, sendWaitlistInvite } from "@/lib/waitlist-admin";

// Správa waitlistu — jen pro superadmina (src/lib/superadmin-config.ts).

async function requireAdmin() {
  const user = await getSessionUser();
  return user && isOperatorAdmin(user.email) ? user : null;
}

const Action = z.discriminatedUnion("action", [
  z.object({ action: z.literal("invite"), id: z.string().min(1) }),
  z.object({
    action: z.literal("invite_email"),
    email: z.string().trim().toLowerCase().email().max(254),
    name: z.string().trim().max(120).optional(),
  }),
]);

export async function GET() {
  if (!(await requireAdmin())) return NextResponse.json({ error: "Přístup jen pro provozovatele." }, { status: 403 });
  return NextResponse.json({ data: await listWaitlist() });
}

export async function POST(req: Request) {
  if (!(await requireAdmin())) return NextResponse.json({ error: "Přístup jen pro provozovatele." }, { status: 403 });
  const parsed = Action.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Neplatný požadavek." }, { status: 400 });
  await ensureDatabaseReady();
  const now = new Date().toISOString();

  let entry: { email: string; name: string | null } | undefined;
  if (parsed.data.action === "invite") {
    [entry] = await db
      .update(waitlistEntries)
      .set({ invitedAt: now })
      .where(eq(waitlistEntries.id, parsed.data.id))
      .returning({ email: waitlistEntries.email, name: waitlistEntries.name });
    if (!entry) return NextResponse.json({ error: "Přihláška nenalezena." }, { status: 404 });
  } else {
    const { email, name } = parsed.data;
    [entry] = await db
      .insert(waitlistEntries)
      .values({ id: crypto.randomUUID(), email, name: name || null, createdAt: now, invitedAt: now })
      .onConflictDoUpdate({ target: waitlistEntries.email, set: { invitedAt: now } })
      .returning({ email: waitlistEntries.email, name: waitlistEntries.name });
  }

  const delivered = await sendWaitlistInvite(entry);
  return NextResponse.json({ ok: true, delivered });
}

export async function DELETE(req: Request) {
  if (!(await requireAdmin())) return NextResponse.json({ error: "Přístup jen pro provozovatele." }, { status: 403 });
  const id = new URL(req.url).searchParams.get("id");
  if (!id) return NextResponse.json({ error: "Chybí ID." }, { status: 400 });
  await ensureDatabaseReady();
  await db.delete(waitlistEntries).where(eq(waitlistEntries.id, id));
  return NextResponse.json({ ok: true });
}
