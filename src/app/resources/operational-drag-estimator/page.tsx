import { publicMetadata } from "@/config/public-metadata";
import { PrivateEquityResource } from "@/components/resources/PrivateEquityResource";

export const metadata = publicMetadata(
  "/resources/operational-drag-estimator",
  "Handoff calculator",
  "Estimate time spent checking evidence, waiting for reviews, and verifying outcomes. Compare hands-on work with waiting time.",
);

export default function OperationalDragEstimatorPage() {
  return <PrivateEquityResource kind="drag" />;
}
