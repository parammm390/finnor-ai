import { expect, it } from "vitest";
import { sha256 } from "@finnor/ooxml";
import { readPayableAmendment } from "../../packages/artifacts/src/workbook-literal";
import { portfolioServiceRebateWorkbook } from "../artifact-corpus/eligibility-distribution";
import { withPayable } from "../helpers/payable-workbook";

it("binds the due-now increase to the two exact consecutive versions and one entity", async () => {
  const scope = {entityId:"company", contractId:"terms", currency:"USD", deadline:Date.now()+5000};
  const book = portfolioServiceRebateWorkbook(["terms","USD","1","300","500","1","2026-01-01","5"]);
  function source(amount:string, versionId:string, parentVersionId:string|null) {
    const bytes = withPayable(book, {...scope, amount});
    return {documentId:"agreement", bytes, digest:sha256(bytes), versionId, parentVersionId};
  }
  const a = source("0","17",null), b = source("3","18","17");
  expect(await readPayableAmendment(a,b,scope)).toMatchObject({delta:"3", executable:false,
    previous:{amount:"0",versionId:"17"}, current:{amount:"3",versionId:"18",anchor:"cell:2!B4"}});
  for (const other of [{...b,digest:a.digest}, {...b,parentVersionId:null}, {...b,documentId:"other"}, source("3.0","18","17")])
    await expect(readPayableAmendment(a,other,scope)).rejects.toThrow();
  for (const changed of [{entityId:"peer"},{contractId:"other"},{currency:"EUR"},{deadline:0}])
    await expect(readPayableAmendment(a,b,{...scope,...changed})).rejects.toThrow();
});
