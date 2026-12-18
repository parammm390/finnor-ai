import type { Metadata } from "next"

export function publicMetadata(path: string, page: string, description: string): Metadata {
  const url = "https://finnorai.com" + path
  const title = path === "/" ? "Centropy | " + page : page + " | Centropy"
  const image = {
    url: "https://finnorai.com/og-image.png",
    width: 1200,
    height: 630,
    alt: "Centropy, the AI workspace for private equity teams",
  }
  return {
    title: { absolute: title },
    description,
    alternates: { canonical: url },
    openGraph: { title, description, url, siteName: "Centropy", images: [image], type: "website" },
    twitter: { card: "summary_large_image", title, description, images: [image] },
  }
}
