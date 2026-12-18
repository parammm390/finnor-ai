import { publicMetadata } from "@/config/public-metadata";
import { PrivateEquityResource } from "@/components/resources/PrivateEquityResource";

export const metadata = publicMetadata(
  "/trust-safety",
  "Trust and safety",
  "Review how Centropy handles access, conflicting evidence, human decisions, and recovery when a deal workflow is interrupted.",
);

export default function TrustSafetyRoute() {
  return <PrivateEquityResource kind="trust" />;
}
