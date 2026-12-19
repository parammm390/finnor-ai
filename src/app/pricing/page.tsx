import { PageIdentity } from "@/components/marketing/PageIdentity";
import { publicMetadata } from "@/config/public-metadata";

import CentropyMarketingPage from "@/components/marketing/CentropyMarketingPage";

export const metadata = publicMetadata(
  "/pricing",
  "Private equity AI deployment pricing",
  "See what a Centropy deployment covers, how Finnor scopes integrations and support, and what drives the final price for your firm.",
);

export default function PricingRoute() {
  return (
    <>
      <PageIdentity metadata={metadata} />
      <CentropyMarketingPage route="pricing" />
    </>
  );
}
