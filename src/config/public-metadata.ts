import type { Metadata } from "next"

export const publicOrigin = "https://finnorai.com"

export const publicSiteName = "Centropy by FINNOR"

export function publicMetadata(path: string, page: string, description: string) {
  const url = publicOrigin + (path === "/" ? "" : path)
  const title = path === "/" ? publicSiteName + " | " + page : page + (path === "/product" ? " | " + publicSiteName : " | FINNOR")
  const image = {
    url: publicOrigin + "/og-image.png",
    width: 1200,
    height: 630,
    alt: publicSiteName + ", the AI workspace for private equity teams",
  }
  return {
    title: { absolute: title },
    description,
    robots: {
      index: true,
      follow: true,
      googleBot: {
        index: true,
        follow: true,
        "max-image-preview": "large",
        "max-snippet": -1,
        "max-video-preview": -1,
      },
    },
    alternates: { canonical: url },
    openGraph: { title, description, url, siteName: publicSiteName, locale: "en_US", images: [image], type: "website" },
    twitter: { card: "summary_large_image", title, description, images: [image] },
  } satisfies Metadata
}
