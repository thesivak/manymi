import type { NextConfig } from "next";

// Bezpečnostní hlavičky (audit E24). HSTS nastavuje Vercel; includeSubDomains
// záměrně neřešíme bez rozhodnutí o subdoménách.
const SECURITY_HEADERS = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "SAMEORIGIN" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
  {
    key: "Content-Security-Policy",
    value: "frame-ancestors 'self'; base-uri 'self'; object-src 'none'; form-action 'self'",
  },
];

const PDF_FONTS = ["./src/assets/fonts/**/*"];
const PDF_ROUTES = [
  "/api/invoices/[id]/pdf",
  "/api/invoices/preview-pdf",
  "/api/invoices/[id]/actions", // příloha e-mailu
  "/api/mcp", // get_invoice_pdf
  "/api/recurring", // ruční spuštění pravidelné faktury s e-mailem
  "/api/cron/daily", // pravidelné faktury s e-mailem
];

const nextConfig: NextConfig = {
  compress: true,
  poweredByHeader: false,
  async headers() {
    return [{ source: "/:path*", headers: SECURITY_HEADERS }];
  },
  serverExternalPackages: ["pdfkit", "postgres"],
  experimental: {
    optimizePackageImports: ["lucide-react"],
  },
  // Generátor PDF (src/lib/pdf/invoice-pdf.ts) čte TTF fonty za běhu z disku, takže je musí
  // dostat každá route, která PDF vyrábí — jinak na Vercelu chybí. Při nové takové route ji
  // přidejte sem (hlídá to src/__tests__/pdf-font-tracing.test.ts).
  outputFileTracingIncludes: Object.fromEntries(PDF_ROUTES.map((route) => [route, PDF_FONTS])),
};

export default nextConfig;
