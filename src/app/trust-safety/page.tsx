import { PageIdentity } from "@/components/marketing/PageIdentity";
import { publicMetadata } from "@/config/public-metadata";
import { PrivateEquityResource } from "@/components/resources/PrivateEquityResource";

export const metadata = publicMetadata(
  "/trust-safety",
  "Deal data access, AI permissions and approvals",
  "Review how Centropy handles access, conflicting evidence, human decisions, and recovery when a deal workflow is interrupted.",
);

export default function TrustSafetyRoute() {
  return (
    <>
      <PageIdentity metadata={metadata} />
      <PrivateEquityResource kind="trust" />
    </>
  );
}
