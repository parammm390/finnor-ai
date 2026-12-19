import { PageIdentity } from "@/components/marketing/PageIdentity";
import { publicMetadata } from "@/config/public-metadata";

import CentropyMarketingPage from "@/components/marketing/CentropyMarketingPage";

export const metadata = publicMetadata(
  "/capabilities",
  "AI for diligence, underwriting and IC review",
  "See how Centropy connects diligence, underwriting, investment committee review, and closing work to their underlying evidence.",
);

export default function CapabilitiesRoute() {
  return (
    <>
      <PageIdentity metadata={metadata} />
      <CentropyMarketingPage route="capabilities" />
    </>
  );
}
