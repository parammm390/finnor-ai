/** Extra pre-enrolled signers, not the V5 qualification workload. */
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';

const [directory, variant] = process.argv.slice(2);
if (!directory || !variant || !['reversal','wrong-volume','foreign-bank','higher-fee','denied','foreign-vehicle','stale-close'].includes(variant))
  throw Error('Provide a new output directory and a finance variant');
const output=resolve(directory);
await mkdir(output,{mode:0o700});
const profile=JSON.parse(await readFile(new URL('../../tests/integration/fixtures/standing-settlement/offered-cases.json',import.meta.url),'utf8'));
const socket=createServer().listen(0,'127.0.0.1');
await once(socket,'listening');
const address=socket.address();
if (!address || typeof address==='string') throw Error('Missing loopback port');
const port=address.port;
socket.close();
await once(socket,'close');
Object.assign(process.env,{NODE_ENV:'test',FINNOR_TEST_MANAGED_EXTENSIONS:'omit'});
const db=new EmbeddedPostgres({databaseDir:await mkdtemp(join(tmpdir(),'supplier-review-')),user:'finnor',password:'finnor',
  port,persistent:false,postgresFlags:['-c','unix_socket_directories=','-c','listen_addresses=127.0.0.1',
    '-c','track_commit_timestamp=on','-c','max_connections='+profile.postgresMaxConnections],onLog(){}});
try {
  await db.initialise();await db.start();await db.createDatabase('finnor');
  const url='postgres://finnor:finnor@127.0.0.1:'+port+'/finnor';
  await (await import('../../packages/db/migrate')).migrate(url);
  const admin=new pg.Client({connectionString:url});
  await admin.connect();
  try { await admin.query("ALTER ROLE finnor_worker LOGIN PASSWORD 'finnor_worker'"); }
  finally {await admin.end();}
  execFileSync(process.execPath,['node_modules/vitest/vitest.mjs','run','tests/integration/pe-objective-world-scope.test.ts',
    '--maxWorkers=1','--no-file-parallelism','-t','delivers the rebate-v5-adverse '],{
    timeout:240000,stdio:'inherit',env:{PATH:process.env.PATH,HOME:process.env.HOME,NODE_ENV:'test',
      DATABASE_URL:url,ADMIN_DATABASE_URL:url,AUTH_DEV_BYPASS:'0',SECRETS_PROVIDER:'env',FINNOR_TEST_MANAGED_EXTENSIONS:'omit',
      FINNOR_DB_POOL_MAX:String(profile.dbPoolMax),LOG_LEVEL:'silent',FINNOR_PE_OBJECTIVE_EVIDENCE_DIR:output,
      FINNOR_V5_SUPPLIER_JOURNEY:'1',FINNOR_S7_EXIT_TEST:variant},
  });
  console.log(await readFile(join(output,'signed-exit.json'),'utf8'));
} finally { await db.stop(); }
