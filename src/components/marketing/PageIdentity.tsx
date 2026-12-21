import { publicOrigin, publicSiteName, type publicMetadata } from "@/config/public-metadata"
import { siteConfig } from "@/config/site"
import { faqItems, productCategory } from "@/content/commercial-truth"

type PageMetadata = ReturnType<typeof publicMetadata>

export function PageIdentity({ metadata }: { metadata: PageMetadata }) {
  const { url, title, description } = metadata.openGraph
  const organization = { "@id": publicOrigin + "/#organization" }
  const website = { "@id": publicOrigin + "/#website" }
  const software = { "@id": publicOrigin + "/#centropy" }
  const faq = url === publicOrigin + "/faq"
  const productPage = url === publicOrigin || url === publicOrigin + "/product"
  const pageType = faq ? "FAQPage" : url === publicOrigin + "/resources" ? "CollectionPage" : "WebPage"
  const graph = [
    { "@type": "Organization", ...organization, name: "FINNOR", url: publicOrigin,
      description: "FINNOR builds Centropy, an AI workspace for US private equity teams.", email: siteConfig.contactEmail },
    { "@type": "WebSite", ...website, url: publicOrigin, name: publicSiteName,
      alternateName: "FINNOR", publisher: organization, inLanguage: "en-US" },
    {
      "@type": pageType,
      "@id": url + "#webpage",
      name: title,
      url,
      description,
      isPartOf: website,
      publisher: organization,
      inLanguage: "en-US",
      ...(productPage && { about: software }),
      ...(faq && {
        mainEntity: faqItems.map(({ question, answer }) => ({
          "@type": "Question", name: question, acceptedAnswer: { "@type": "Answer", text: answer },
        })),
      }),
    },
    ...(productPage ? [{
      "@type": "SoftwareApplication",
      ...software,
      name: siteConfig.name,
      alternateName: publicSiteName,
      url: publicOrigin + "/product",
      applicationCategory: "BusinessApplication",
      applicationSubCategory: productCategory,
      description: siteConfig.description,
      publisher: organization,
    }] : []),
  ]
  return (
    <script
      id="finnor-structured-data"
      type="application/ld+json"
      dangerouslySetInnerHTML={{
        __html: JSON.stringify({ "@context": "https://schema.org", "@graph": graph }).replace(/</g, "\\u003c"),
      }}
    />
  )
}
