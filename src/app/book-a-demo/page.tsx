import { Check } from "lucide-react"
import { MarketingChrome } from "@/components/layout/MarketingChrome"
import { ProductTour } from "@/components/marketing/ProductTour"
import { publicMetadata } from "@/config/public-metadata"
import { RequestForm } from "./RequestForm"
import s from "./request.module.css"

export const metadata = publicMetadata(
  "/book-a-demo",
  "Book a demo",
  "Plan a Centropy walkthrough with Finnor AI for your deal team.",
)

export default function BookDemo() {
  return (
    <MarketingChrome closing={false}>
      <section className={s.page}>
        <div className={s.pitch}>
          <h1>See Centropy on a deal like yours.</h1>
          <p>
            Tell us where the review slows down. We’ll walk through that part of a deal with your team, using
            fictional records.
          </p>
          <ul>
            <li>
              <Check /> Follow a figure back to the source file.
            </li>
            <li>
              <Check /> Find the missing evidence behind a blocked filing.
            </li>
            <li>
              <Check /> Test an assumption and carry it into the memo.
            </li>
          </ul>
          <ProductTour />
        </div>
        <RequestForm />
      </section>
    </MarketingChrome>
  )
}
