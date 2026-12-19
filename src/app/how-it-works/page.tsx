import { PageIdentity } from "@/components/marketing/PageIdentity";
import { publicMetadata } from "@/config/public-metadata";

import CentropyMarketingPage from "@/components/marketing/CentropyMarketingPage";

export const metadata = publicMetadata(
  "/how-it-works",
  "How to deploy AI in a private equity firm",
  "Find out how your team chooses a workflow with Finnor, connects records, defines approvals, and tests a Centropy deployment.",
);

export default function HowItWorksRoute() {
  return (
    <>
      <PageIdentity metadata={metadata} />
      <CentropyMarketingPage route="how-it-works" />
    </>
  );
}
