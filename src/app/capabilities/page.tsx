import { publicMetadata } from "@/config/public-metadata";

import CentropyMarketingPage from "@/components/marketing/CentropyMarketingPage";

export const metadata = publicMetadata(
  "/capabilities",
  "Capabilities",
  "See how Centropy connects diligence, underwriting, investment committee review, and closing work to their underlying evidence.",
);

export default function CapabilitiesRoute() {
  return <CentropyMarketingPage route="capabilities" />;
}
