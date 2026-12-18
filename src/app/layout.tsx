import type { Metadata } from "next";
import { IBM_Plex_Mono, Manrope, Outfit } from "next/font/google";
import localFont from "next/font/local";
import { GeistSans } from "geist/font/sans";
import { GeistMono } from "geist/font/mono";
import { publicMetadata } from "@/config/public-metadata";
import { siteConfig } from "@/config/site";
import "./globals.css";

const outfit = Outfit({
  subsets: ["latin"],
  variable: "--font-outfit",
  display: "swap",
});

const manrope = Manrope({
  subsets: ["latin"],
  variable: "--font-manrope",
  display: "swap",
});

const plexMono = IBM_Plex_Mono({
  subsets: ["latin"],
  variable: "--font-mono",
  weight: "500",
  display: "swap",
});

const satoshi = localFont({
  src: [
    { path: "../../public/fonts/Satoshi-Regular.woff2", weight: "400", style: "normal" },
    { path: "../../public/fonts/Satoshi-Medium.woff2", weight: "500", style: "normal" },
    { path: "../../public/fonts/Satoshi-Bold.woff2", weight: "700", style: "normal" },
  ],
  variable: "--font-satoshi",
  display: "swap",
  fallback: ["Arial", "sans-serif"],
});

export const metadata: Metadata = {
  metadataBase: new URL("https://finnorai.com"),
  ...publicMetadata("/", "AI workspace for private equity teams", siteConfig.description),
  applicationName: "Centropy",
  title: {
    default: "Centropy | AI workspace for private equity teams",
    template: "%s | Centropy",
  },
  keywords: [
    "private equity decision infrastructure",
    "private equity execution infrastructure",
    "deal truth",
    "underwriting lineage",
    "investment committee governance",
    "private equity workflow",
    "governed AI workforce",
    "Centropy Workspace",
    "Centropy",
  ],
  authors: [{ name: "FINNOR", url: "https://finnorai.com" }],
  creator: "FINNOR",
  publisher: "FINNOR",
  category: "Business software",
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
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body
        className={`${manrope.variable} ${outfit.variable} ${satoshi.variable} ${plexMono.variable} ${GeistSans.variable} ${GeistMono.variable} ${manrope.className} antialiased`}
      >
        <script
          id="finnor-structured-data"
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: JSON.stringify({
              "@context": "https://schema.org",
              "@graph": [
                {
                  "@type": "Organization",
                  "@id": "https://finnorai.com/#organization",
                  name: "FINNOR",
                  alternateName: ["FINNOR"],
                  url: "https://finnorai.com",
                  email: "param@finnorai.com",
                  description: "Finnor builds Centropy, the AI workspace for private equity teams.",
                  sameAs: ["https://www.linkedin.com/in/param-dave16"],
                },
                {
                  "@type": "WebSite",
                  "@id": "https://finnorai.com/#website",
                  url: "https://finnorai.com",
                  name: "Centropy",
                  alternateName: "Centropy by FINNOR",
                  publisher: { "@id": "https://finnorai.com/#organization" },
                  inLanguage: "en-US",
                },
                {
                  "@type": "WebPage",
                  "@id": "https://finnorai.com/#webpage",
                  url: "https://finnorai.com",
                  name: "Centropy | AI workspace for private equity teams",
                  description: siteConfig.description,
                  isPartOf: { "@id": "https://finnorai.com/#website" },
                  about: { "@id": "https://finnorai.com/#product" },
                  inLanguage: "en-US",
                },
                {
                  "@type": "Product",
                  "@id": "https://finnorai.com/#product",
                  name: "Centropy",
                  category: "Private Equity decision + execution infrastructure",
                  description: siteConfig.description,
                  brand: { "@type": "Brand", name: "Centropy" },
                  manufacturer: { "@id": "https://finnorai.com/#organization" },
                  audience: {
                    "@type": "BusinessAudience",
                    audienceType: "Private equity investment and operating teams",
                  },
                  offers: {
                    "@type": "Offer",
                    priceCurrency: "USD",
                    price: "30000",
                    description:
                      "Production deployments start around $30,000; final pricing depends on implementation scope and ongoing operating and support requirements.",
                    url: "https://finnorai.com/pricing",
                    availability: "https://schema.org/InStock",
                  },
                },
                {
                  "@type": "SoftwareApplication",
                  "@id": "https://finnorai.com/#centropy",
                  name: "Centropy Workspace",
                  applicationCategory: "BusinessApplication",
                  brand: { "@type": "Brand", name: "Centropy" },
                  operatingSystem: "Cloud",
                  url: "https://finnorai.com",
                  description:
                    "The command and work surface for Centropy deployments, used to understand, direct, approve and inspect operational work.",
                  isPartOf: { "@id": "https://finnorai.com/#product" },
                },
              ],
            }),
          }}
        />
        {children}
      </body>
    </html>
  );
}
