import { publicMetadata } from "@/config/public-metadata";

import CentropyMarketingPage from "@/components/marketing/CentropyMarketingPage";

export const metadata = publicMetadata(
  "/how-it-works",
  "How it works",
  "Find out how your team chooses a workflow with Finnor, connects records, defines approvals, and tests a Centropy deployment.",
);

export default function HowItWorksRoute() {
  return <CentropyMarketingPage route="how-it-works" />;
}
