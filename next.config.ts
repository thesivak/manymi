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
  outputFileTracingIncludes: {
    "/api/invoices/[id]/pdf": ["./src/assets/fonts/**/*"],
    "/api/invoices/preview-pdf": ["./src/assets/fonts/**/*"],
  },
};

export default nextConfig;
