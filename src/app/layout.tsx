import type { Metadata, Viewport } from "next";
import "@fontsource-variable/archivo";
import "@fontsource-variable/inter";
import "./globals.css";
import { SITE_URL } from "@/lib/site-urls";
import { UiProviders } from "@/components/ui/providers";

const description =
  "Česká online fakturace od základu stavěná pro AI. Faktury, banka, pokladna, sklad i export pro účetní v jednom předplatném. Napojte Claude Code, Codex nebo Cursor přes MCP.";

// Icons (favicon.ico, icon.svg, apple-icon.png, opengraph-image.png) and manifest.ts
// live next to this file and are picked up by Next.js file conventions.
export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: "Manymi",
  description,
  applicationName: "Manymi",
  appleWebApp: { title: "Manymi", capable: true, statusBarStyle: "default" },
  openGraph: {
    type: "website",
    siteName: "Manymi",
    locale: "cs_CZ",
    title: "Manymi",
    description,
  },
  twitter: { card: "summary_large_image", title: "Manymi", description },
};

export const viewport: Viewport = {
  themeColor: "#FFFFFF",
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="cs">
      <body>
        <UiProviders>{children}</UiProviders>
      </body>
    </html>
  );
}
