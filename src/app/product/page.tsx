import { PageIdentity } from "@/components/marketing/PageIdentity";
import { publicMetadata } from "@/config/public-metadata";

import CentropyMarketingPage from "@/components/marketing/CentropyMarketingPage";

export const metadata = publicMetadata(
  "/product",
  "Private equity deal analysis and diligence software",
  "Explore a sample deal in Centropy, from source documents and financial analysis through committee review and closing conditions.",
);

export default function ProductRoute() {
  return (
    <>
      <PageIdentity metadata={metadata} />
      <CentropyMarketingPage route="product" />
    </>
  );
}
