import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Centropy by Finnor",
    short_name: "Centropy",
    description:
      "Centropy helps private equity teams analyze deals, trace figures to source documents, and prepare investment memos for committee review.",
    id: "/",
    start_url: "/centropy/bots",
    scope: "/",
    shortcuts: [
      { name: "Bots", url: "/centropy/bots" },
      { name: "My work", url: "/centropy?view=work" },
      { name: "New investigation", url: "/centropy" },
    ],
    display: "standalone",
    background_color: "#141414",
    theme_color: "#141414",
    icons: [
      { src: "/centropy-192.png", sizes: "192x192", type: "image/png" },
      { src: "/centropy-512.png", sizes: "512x512", type: "image/png" },
      {
        src: "/icon.svg",
        sizes: "any",
        type: "image/svg+xml",
      },
    ],
  };
}
