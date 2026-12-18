import { publicMetadata } from "@/config/public-metadata";
import { PrivateEquityResource } from "@/components/resources/PrivateEquityResource";

export const metadata = publicMetadata(
  "/resources",
  "Resources for deal teams",
  "Explore Centropy’s operating glossary, estimate the time spent on deal handoffs, and work through a deployment checklist.",
);

export default function ResourcesPage() {
  return <PrivateEquityResource kind="hub" />;
}
