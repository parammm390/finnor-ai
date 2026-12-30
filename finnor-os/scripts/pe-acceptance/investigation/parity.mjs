// Offline experiment. Preserve sklearn's float32 input boundary, float64 splits,
// tree order and class posterior. No source text from an estimator is evaluated.
import { readFileSync,writeFileSync } from "node:fs"
import { join } from "node:path"
const root = process.argv[2]
const read = file => JSON.parse(readFileSync(join(root,file),"utf8"))
const trees = read("parity-trees.json")
const rows = read("2024-inputs.json")
function predict({facts:f}) {
  const assets = +f.assets, c = +f.operatingCash, n = +f.netIncome
  const wc = +f.currentAssets - +f.currentLiabilities
  const x = new Float32Array([...[c,n,wc,+f.liabilities,n-c].map(v=>Math.max(-2,Math.min(2,v/assets))),
    Number(c<0),Number(n<0),Number(wc<0),Math.log10(assets)])
  let p = 0
  for (const {left,right,feature,split,value} of trees) {
    let j = 0
    while (left[j] !== -1) j = x[feature[j]] <= split[j] ? left[j] : right[j]
    p += value[j]
  }
  return p / trees.length
}
const scores = rows.map(row => {
  const start = performance.now()
  const p = predict(row)
  return {case:row.case, p, ms:performance.now()-start}
})
const start = performance.now()
const repeated = rows.map(predict)
const batchMs = performance.now()-start
if (scores.some((r,i)=>r.p!==repeated[i])) throw Error("Unstable execution")
writeFileSync(join(root,"parity-candidate.json"),JSON.stringify(scores),{flag:"wx"})
writeFileSync(join(root,"parity-node-ms.json"),JSON.stringify(batchMs),{flag:"wx"})
