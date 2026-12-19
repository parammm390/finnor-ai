import { PageIdentity } from "@/components/marketing/PageIdentity";
import { publicMetadata } from "@/config/public-metadata";
import { PrivateEquityResource } from "@/components/resources/PrivateEquityResource";

export const metadata = publicMetadata(
  "/resources/operating-glossary",
  "Private equity deal workflow glossary",
  "Search definitions of Centropy terms, from Company Brain and underwriting lineage to investment committee decisions and proof.",
);

export default function OperatingGlossaryPage() {
  return (
    <>
      <PageIdentity metadata={metadata} />
      <PrivateEquityResource kind="glossary" />
    </>
  );
}
