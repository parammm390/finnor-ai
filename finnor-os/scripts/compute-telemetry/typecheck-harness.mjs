import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// Typecheck the disposable harness under its actual dependency injection:
// compute-control's sole ./index dependency resolves to the same explicit
// queryable adapter used by the runtime loader. This avoids pulling unrelated
// application/database exports into an isolated harness check. It does not
// replace repository-wide TypeScript or actual-role integration verification.
const names=["paired-candidate-cost.mts","paired-pressure-cost.mts","actual-control-costs.mts",
  "control-owner-adapter.mts","qualify-current-time.mts","local-postgres.mts","fixture.mts",
  "audit-ledger.mts","profile-bootstrap.mts"];
const roots=names.map(name=>fileURLToPath(new URL(name,import.meta.url)));
const owner=fileURLToPath(new URL("../../packages/db/compute-control.ts",import.meta.url));
const adapter=fileURLToPath(new URL("./control-owner-adapter.mts",import.meta.url));
const options={noEmit:true,strict:true,skipLibCheck:true,esModuleInterop:true,allowImportingTsExtensions:true,
  target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext,moduleResolution:ts.ModuleResolutionKind.Bundler};
const host=ts.createCompilerHost(options);
let adaptations=0;
host.resolveModuleNames=(moduleNames,containingFile)=>moduleNames.map(name=>{
  if(containingFile===owner&&(name==="./index"||name==="./index.ts")) {
    adaptations++;
    return {resolvedFileName:adapter,extension:ts.Extension.Mts,isExternalLibraryImport:false};
  }
  return ts.resolveModuleName(name,containingFile,options,host).resolvedModule;
});
const program=ts.createProgram(roots,options,host);
const diagnostics=ts.getPreEmitDiagnostics(program);
assert.ok(adaptations>0,"The actual control-owner queryable dependency was not typechecked");
if(diagnostics.length) {
  console.error(ts.formatDiagnosticsWithColorAndContext(diagnostics,{
    getCanonicalFileName:name=>name,getCurrentDirectory:()=>process.cwd(),getNewLine:()=>"\n"}));
  process.exitCode=1;
} else {
  const sourceSha256=Object.fromEntries(await Promise.all(names.map(async(name,index)=>
    [name,createHash("sha256").update(await readFile(roots[index])).digest("hex")])));
  console.log(JSON.stringify({schema:"finnor.compute-telemetry.harness-typecheck.v1",passed:true,
    typescriptVersion:ts.version,sourceSha256,queryableDependencyAdaptations:adaptations,
    scope:"Strict isolated harness TypeScript with the exact runtime queryable adapter; no repository-wide compilation claim."},null,2));
}
