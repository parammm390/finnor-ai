import type { Metadata } from "next";
import "@fontsource-variable/manrope";
import "@fontsource/ibm-plex-mono/500.css";
import localFont from "next/font/local";
import { publicOrigin } from "@/config/public-metadata";
import "./globals.css";

const satoshi = localFont({
  src: [
    { path: "../../public/fonts/Satoshi-Regular.woff2", weight: "400", style: "normal" },
    { path: "../../public/fonts/Satoshi-Medium.woff2", weight: "500", style: "normal" },
    { path: "../../public/fonts/Satoshi-Bold.woff2", weight: "700", style: "normal" },
  ],
  variable: "--font-satoshi",
  display: "swap",
  preload: false,
  fallback: ["Arial", "sans-serif"],
});

export const metadata: Metadata = {
  metadataBase: new URL(publicOrigin),
  // Public pages opt in through publicMetadata. Workspace routes inherit this default.
  robots: { index: false, follow: false },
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
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en-US">
      <body className={`${satoshi.variable} antialiased`}>
        {children}
      </body>
    </html>
  );
}
