import { PageIdentity } from "@/components/marketing/PageIdentity";
import { publicMetadata } from "@/config/public-metadata";

import CentropyMarketingPage from "@/components/marketing/CentropyMarketingPage";

export const metadata = publicMetadata(
  "/faq",
  "Private equity AI questions and answers",
  "Answers about Centropy for deal teams, including source documents, bot permissions, human approvals, deployment, and pricing.",
);

export default function FaqRoute() {
  return (
    <>
      <PageIdentity metadata={metadata} />
      <CentropyMarketingPage route="faq" />
    </>
  );
}
