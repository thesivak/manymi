import type { MetadataRoute } from "next";
import { SITE_URL } from "@/lib/site-urls";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: "*", allow: ["/", "/waitlist"], disallow: ["/api/"] },
    sitemap: `${SITE_URL}/sitemap.xml`,
  };
}
