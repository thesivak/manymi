import type { Metadata } from "next";
import { AuthShell } from "@/components/auth/AuthShell";
import { SignedPdfDownload } from "@/components/SignedPdfDownload";

// Token je ve fragmentu URL (#…), který se serveru neposílá; stránka sama nic tajného nedostane.
export const metadata: Metadata = {
  title: "Stažení PDF — Manymi",
  referrer: "no-referrer",
  robots: { index: false, follow: false },
};

export default async function SignedPdfDownloadPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return (
    <AuthShell eyebrow="Doklad" title="Stažení PDF">
      <SignedPdfDownload invoiceId={id} />
    </AuthShell>
  );
}
