import type { MetadataRoute } from "next"
import { publicOrigin } from "@/config/public-metadata"
import { reviewPath } from "@/content/transaction-forecasts"
import { guideKeys, guidePath } from "@/content/deal-guides"

export default function sitemap(): MetadataRoute.Sitemap {
  const routes = [
    "",
    "/product",
    "/capabilities",
    "/how-it-works",
    "/pricing",
    "/faq",
    "/resources",
    reviewPath,
    ...guideKeys.map(guidePath),
    "/resources/operational-drag-estimator",
    "/resources/deployment-readiness-checklist",
    "/resources/operating-glossary",
    "/trust-safety",
    "/privacy",
    "/terms",
  ]

  // Omit lastmod until we can source a substantive revision date per page.
  return routes.map((route) => ({ url: publicOrigin + route }))
}
