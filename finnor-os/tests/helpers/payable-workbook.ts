import { termsWorkbook, withTermsWorksheet } from "../artifact-corpus/eligibility-distribution";

export function withPayable(workbook: Buffer, value: {
  entityId: string; contractId: string; currency: string; amount: string;
}) {
  const sheet = "Due now TEST v1";
  return withTermsWorksheet(workbook, termsWorkbook(sheet,
    ["entity", "contract", "currency", "due_now"],
    [value.entityId, value.contractId, value.currency, value.amount]), sheet);
}
