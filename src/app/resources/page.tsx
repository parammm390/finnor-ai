import { PageIdentity } from "@/components/marketing/PageIdentity";
import { publicMetadata } from "@/config/public-metadata";
import { PrivateEquityResource } from "@/components/resources/PrivateEquityResource";

export const metadata = publicMetadata(
  "/resources",
  "Private equity templates and worked examples",
  "Check a sample investment memo, reconcile diligence findings, compare forecast versions and download the underlying example records.",
);

export default function ResourcesPage() {
  return (
    <>
      <PageIdentity metadata={metadata} />
      <PrivateEquityResource kind="hub" />
    </>
  );
}
