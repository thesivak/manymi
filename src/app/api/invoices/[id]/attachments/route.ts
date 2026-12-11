import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { documentAttachments, invoices } from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import {
  insertDocumentAttachment,
  listDocumentAttachments,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_DOCUMENT,
} from "@/lib/domain/attachments";
import { requireWriteAccess } from "@/lib/permissions";

export async function GET(
  _req: Request,
  context: { params: Promise<{ id: string }> },
) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  const { id } = await context.params;

  const list = await listDocumentAttachments(ctx.activeCompany.id, "invoice", id);

  return NextResponse.json({ data: list });
}

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> },
) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  const forbidden = requireWriteAccess(ctx);
  if (forbidden) return forbidden;
  const { id } = await context.params;

  const [inv] = await db
    .select({ id: invoices.id })
    .from(invoices)
    .where(and(eq(invoices.id, id), eq(invoices.companyId, ctx.activeCompany.id)));
  if (!inv) return NextResponse.json({ error: "Doklad nenalezen." }, { status: 404 });

  const existing = await listDocumentAttachments(ctx.activeCompany.id, "invoice", id);
  if (existing.length >= MAX_ATTACHMENTS_PER_DOCUMENT) {
    return NextResponse.json(
      { error: `K dokladu lze přiložit nejvýše ${MAX_ATTACHMENTS_PER_DOCUMENT} příloh.` },
      { status: 400 },
    );
  }

  const formData = await req.formData().catch(() => null);
  const file = formData?.get("file");
  if (!(file instanceof File)) {
    return NextResponse.json({ error: "Nebyl přiložen žádný soubor." }, { status: 400 });
  }
  if (file.size > MAX_ATTACHMENT_BYTES) {
    return NextResponse.json(
      { error: "Maximální velikost jedné přílohy je 2 MB." },
      { status: 400 },
    );
  }

  const saved = await insertDocumentAttachment(db, {
    companyId: ctx.activeCompany.id,
    ownerType: "invoice",
    ownerId: id,
    file: {
      filename: file.name,
      mimeType: file.type || "application/octet-stream",
      content: Buffer.from(await file.arrayBuffer()),
    },
    now: new Date().toISOString(),
  });

  return NextResponse.json(saved, { status: 201 });
}

export async function DELETE(
  req: Request,
  context: { params: Promise<{ id: string }> },
) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  const forbidden = requireWriteAccess(ctx);
  if (forbidden) return forbidden;
  const { id } = await context.params;
  const attId = new URL(req.url).searchParams.get("attachmentId");
  if (!attId) return NextResponse.json({ error: "Chybí attachmentId." }, { status: 400 });

  await db
    .delete(documentAttachments)
    .where(
      and(
        eq(documentAttachments.id, attId),
        eq(documentAttachments.ownerId, id),
        eq(documentAttachments.companyId, ctx.activeCompany.id),
      ),
    );
  return NextResponse.json({ ok: true });
}
