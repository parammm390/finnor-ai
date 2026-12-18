import { publicMetadata } from "@/config/public-metadata";
import { PrivateEquityResource } from "@/components/resources/PrivateEquityResource";

export const metadata = publicMetadata(
  "/resources/deployment-readiness-checklist",
  "Deployment checklist",
  "Review eight practical steps for a Centropy deployment, from choosing the first workflow through testing and rollback.",
);

export default function DeploymentReadinessChecklistPage() {
  return <PrivateEquityResource kind="readiness" />;
}
