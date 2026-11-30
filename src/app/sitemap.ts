import type { MetadataRoute } from "next";
import { SITE_URL, WAITLIST_PATH } from "@/lib/site-urls";

export default function sitemap(): MetadataRoute.Sitemap {
  return [
    { url: `${SITE_URL}/`, changeFrequency: "weekly", priority: 1 },
    { url: `${SITE_URL}${WAITLIST_PATH}`, changeFrequency: "monthly", priority: 0.6 },
  ];
}
