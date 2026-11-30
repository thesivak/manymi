import type { Metadata, Viewport } from "next";
import "@fontsource-variable/archivo";
import "@fontsource-variable/inter";
import "./globals.css";
import { SITE_URL } from "@/lib/site-urls";

const description =
  "Minimalistická česká online fakturace. Vydané faktury, ARES, SPAYD QR platby a čistý A4 PDF export.";

// Icons (favicon.ico, icon.svg, apple-icon.png, opengraph-image.png) and manifest.ts
// live next to this file and are picked up by Next.js file conventions.
export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: "Manymi — fakturace",
  description,
  applicationName: "Manymi",
  appleWebApp: { title: "Manymi", capable: true, statusBarStyle: "default" },
  openGraph: {
    type: "website",
    siteName: "Manymi",
    locale: "cs_CZ",
    title: "Manymi — fakturace",
    description,
  },
  twitter: { card: "summary_large_image", title: "Manymi — fakturace", description },
};

export const viewport: Viewport = {
  themeColor: "#FFFFFF",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="cs">
      <body>{children}</body>
    </html>
  );
}
