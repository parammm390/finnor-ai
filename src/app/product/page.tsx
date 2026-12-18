import { publicMetadata } from "@/config/public-metadata";

import CentropyMarketingPage from "@/components/marketing/CentropyMarketingPage";

export const metadata = publicMetadata(
  "/product",
  "Product overview",
  "Explore a sample deal in Centropy, from source documents and financial analysis through committee review and closing conditions.",
);

export default function ProductRoute() {
  return <CentropyMarketingPage route="product" />;
}
