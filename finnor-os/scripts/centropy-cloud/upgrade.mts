import { readFile, readdir } from "node:fs/promises";
import { orderMigrationNames } from "../../packages/db/migration-order";
import { migrate } from "../../packages/db/migrate";
import { assertDisposableDatabaseTarget } from "../../packages/db/production-target-guard";

const db=process.env.DATABASE_URL;
if (!db || process.env.FINNOR_SCOPE3_DISPOSABLE_DB!=="1" || new URL(db).hostname!=="127.0.0.1" ||
    !/^\/finnor_scope3_cert_[a-f0-9_]+$/.test(new URL(db).pathname)) throw Error("Fresh dedicated loopback database required");
assertDisposableDatabaseTarget(db,"CLOUD N-1 upgrade");
const root = new URL("../../packages/db/migrations/",import.meta.url);
const names=orderMigrationNames((await readdir(root)).filter(n=>n.endsWith(".sql")));
const prior = await Promise.all(names.slice(0,-1).map(async name=>({name,sql:await readFile(new URL(name,root),"utf8")})));
const installed=await migrate(db,prior), next=await migrate(db), again=await migrate(db);
if (!installed.length || next.length!==1 || next[0]!==names.at(-1) || again.length)
  throw Error("Upgrade did not move exactly one migration");
console.log(JSON.stringify({installed:installed.length,previous:names.at(-2),upgrade:next[0],replay:again.length}));
