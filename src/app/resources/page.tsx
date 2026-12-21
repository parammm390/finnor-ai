import { PageIdentity } from "@/components/marketing/PageIdentity";
import { publicMetadata } from "@/config/public-metadata";
import { PrivateEquityResource } from "@/components/resources/PrivateEquityResource";

export const metadata = publicMetadata(
  "/resources",
  "Private equity software tests, templates and examples",
  "Compare private equity software, test a portfolio report, audit an investment memo and download the source files behind each example.",
);

export default function ResourcesPage() {
  return (
    <>
      <PageIdentity metadata={metadata} />
      <PrivateEquityResource kind="hub" />
    </>
  );
}
