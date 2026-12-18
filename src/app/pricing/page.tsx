import { publicMetadata } from "@/config/public-metadata";

import CentropyMarketingPage from "@/components/marketing/CentropyMarketingPage";

export const metadata = publicMetadata(
  "/pricing",
  "Pricing",
  "See what a Centropy deployment covers, how Finnor scopes integrations and support, and what drives the final price for your firm.",
);

export default function PricingRoute() {
  return <CentropyMarketingPage route="pricing" />;
}
