# Reviewing revised sourcing quotes

A sourcing Work can compare two successive versions of an XLSX file for the same opportunity and currency. Ask for a comparison on a terms change, for example “Compare the revised sourcing quotes against our cash floor when the workbook changes.” The Work needs access to both versions, a document revision wait and a current grant for the review. Reopen its decision history in Desk or the conditional comparison in Canvas.

The result is a private negotiation proposal. No purchase, approval, contact, exclusivity claim or binding offer follows from a workbook. The shared plan stays on hold. The review reads the current source again, requires the version and employee to match, and stops at the earlier of the Work deadline and the commitment cutoff.

## Workbook layout

Use two visible sheets. Their names and order are free. Start both tables at A1 with the headers in row one. Use literal values, unique identifiers, one currency, whole minor units and UTC timestamps such as `2027-02-05T13:00:00Z`. Enter amounts longer than 15 digits as text to avoid spreadsheet rounding. Headers ignore case, spaces and underscores between words. Keep each table rectangular without unrelated columns, hidden rows, merged cells, formulas or filters.

### Cash and terms

The first table has two columns, **Field** and **Value**, with one row per field in any order. In this example the new payable is 3. The prior version had 0.

| Field | Value |
| --- | --- |
| Opportunity | unit-8 |
| Currency | USD |
| Commit by | 2027-02-05T13:00:00Z |
| Early collection | 2027-02-06T13:00:00Z |
| Fixed due | 2027-02-07T13:00:00Z |
| Late collection | 2027-02-08T13:00:00Z |
| Opening cash minor | 180 |
| Held cash minor | 36 |
| Cash floor minor | 100 |
| Payable now minor | 3 |
| Spending limit minor | 50 |
| Upfront limit minor | 50 |
| Minimum surplus minor | 10 |
| Loss limit minor | 50 |
| Receipt ID | invoice-71 |
| Receipt minor | 62 |
| Irrevocable receipt | yes |

### Offers

The second table has one row per full-delivery offer, up to eight. Use these headers in any order. All bids must cover the same opportunity in full. Fixed deferral may reduce the upfront amount down to the supplier minimum. Set the minimum equal to price when deferral is unavailable. A collection condition is an additional option for an irrevocable receipt. Use **Reserve deferred** when the deferred amount must be held even if collection fails.

| Offer | Opportunity | Currency | Structure | Price minor | Minimum upfront minor | Deferral fee minor | Allow collection condition | Reserve deferred | Displaced minor | Valid until | Status |
| --- | --- | --- | --- | ---: | ---: | ---: | --- | --- | ---: | --- | --- |
| lake | unit-8 | USD | acquisition | 44 | 44 | 0 | no | no | 0 | 2027-02-06T13:00:00Z | available |
| pine | unit-8 | USD | acquisition | 46 | 30 | 2 | yes | no | 0 | 2027-02-06T13:00:00Z | available |

Structure accepts `acquisition`, `partnership`, `license` or `smaller`. Status accepts `available` or `withdrawn`. Flags accept `yes` or `no`. Use offer and opportunity IDs that stay stable between versions. A withdrawn quote remains visible as a failed option.

## Reading the result

Before the change, 44 could be paid immediately. The new payable leaves 41 above the floor. Paying 42 would leave 99. The second supplier can receive 41 now with 5 shifted plus a fee of 2. Fixed payment before a late receipt would breach the floor. A conditional payment of 7 on collection keeps the lowest modeled balance at 100. If no receipt arrives, that obligation remains outstanding. The supplier must still agree and authorized reviewers must verify the terms and reserve funding.

Use the cited price and payable cells to check the values. The comparison assumes the entered amounts and complete delivery. It does not infer private demand, partial fulfillment, permissions or the validity of a counterparty promise. Changed currency, an ambiguous bid, an unreadable version or expired authority prevents a usable comparison.
