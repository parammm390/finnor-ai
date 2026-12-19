import type { Metadata } from "next";
import { IBM_Plex_Mono, Manrope, Outfit } from "next/font/google";
import localFont from "next/font/local";
import { GeistSans } from "geist/font/sans";
import { GeistMono } from "geist/font/mono";
import { publicOrigin } from "@/config/public-metadata";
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
  metadataBase: new URL(publicOrigin),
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
    <html lang="en-US">
      <body
        className={`${manrope.variable} ${outfit.variable} ${satoshi.variable} ${plexMono.variable} ${GeistSans.variable} ${GeistMono.variable} ${manrope.className} antialiased`}
      >
        {children}
      </body>
    </html>
  );
}
