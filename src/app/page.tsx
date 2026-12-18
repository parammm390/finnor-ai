import { publicMetadata } from "@/config/public-metadata";
import { siteConfig } from "@/config/site";

import CentropyHome from "@/components/rebuild/CentropyHome";

export const metadata = publicMetadata("/", "AI workspace for private equity teams", siteConfig.description);

export default function Home() {
  return <CentropyHome />;
}
