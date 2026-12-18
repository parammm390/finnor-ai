import type { QuoteBook } from "@finnor/private-equity/src/economic-orchestration/quote-workbook";
import { commercialTerms } from "./commercial-choices";

// All bids cover the same opportunity in full. There is no nomination or
// information release to authorize. Derive the smallest shift needed now
// and retain the adjacent failing term for comparison. The shared decision
// engine still checks every dated balance, total spend, loss and expiry.
export function quotedAlternatives(book: QuoteBook) {
  const c = book.terms;
  const free = BigInt(c["opening cash minor"]) - BigInt(c["held cash minor"])
    - BigInt(c["payable now minor"]) - BigInt(c["cash floor minor"]);
  const offers = book.quotes.map(q => {
    const price = BigInt(q["price minor"]);
    const available = price - BigInt(q["minimum upfront minor"]);
    const bounds = [BigInt(c["upfront limit minor"]), free,
      BigInt(c["loss limit minor"]) - BigInt(q["displaced minor"])];
    const cap = bounds.reduce((a, b) => a < b ? a : b);
    const required = price > cap ? price - cap : 0n;
    const reduction = required > available ? available : required;
    const reductions = reduction > 1n ? [String(reduction - 1n), String(reduction)] : [String(reduction)];
    return {
      id: q.offer, kind: q.structure, delivery: "all", price: q["price minor"], displaced: q["displaced minor"],
      expiresAt: q["valid until"], buyerMaximumNow: c["upfront limit minor"], sellerMinimumNow: q["minimum upfront minor"],
      ...(q.status === "withdrawn" && { restrictions: ["seller-withdrawn"] }),
      ...(reduction > 0n && { flexibility: { reductions, premium: q["deferral fee minor"],
        allowReceiptCondition: q["allow collection condition"], reserveRegardless: q["reserve deferred"] } }),
    };
  });
  const terms = commercialTerms.parse({
    unit: c.opportunity, currency: c.currency, start: c["opening cash minor"], held: c["held cash minor"],
    dueNow: c["payable now minor"], floor: c["cash floor minor"], spendingLimit: c["spending limit minor"],
    minimumSurplus: c["minimum surplus minor"], lossLimit: c["loss limit minor"], commitBy: c["commit by"],
    fixedDue: c["fixed due"], early: c["early collection"], late: c["late collection"],
    collection: { id: c["receipt id"], amount: c["receipt minor"], irrevocable: c["irrevocable receipt"] },
    methods: [], histories: [], fullDelivery: true, maxInquiryLoss: "0", reliefAvailable: 0, reliefUnitCost: "0", offers,
  });
  return { terms, anchor: book.payableCell };
}
