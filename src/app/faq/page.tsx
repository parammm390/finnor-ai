import { publicMetadata } from "@/config/public-metadata";

import CentropyMarketingPage from "@/components/marketing/CentropyMarketingPage";
import { faqItems } from "@/content/commercial-truth";

export const metadata = publicMetadata(
  "/faq",
  "Frequently asked questions",
  "Answers about Centropy for deal teams, including source documents, bot permissions, human approvals, deployment, and pricing.",
);

export default function FaqRoute() {
  return (
    <>
      <script
        id="finnor-faq-structured-data"
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: JSON.stringify({
            "@context": "https://schema.org",
            "@type": "FAQPage",
            mainEntity: faqItems.map((item) => ({
              "@type": "Question",
              name: item.question,
              acceptedAnswer: { "@type": "Answer", text: item.answer },
            })),
          }),
        }}
      />
      <CentropyMarketingPage route="faq" />
    </>
  );
}
