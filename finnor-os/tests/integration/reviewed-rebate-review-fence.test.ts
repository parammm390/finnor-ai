import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import pg from 'pg';
import { lockReviewedArtifactVersionTx } from '../../packages/private-equity/src/reviewed-rebate-basis';

// No external connections, tenant migration edits, synthetic approvals for a
// real opportunity, or timing-only race assertions. The pg lock graph proves
// one client actually waited for the other; the third version stays writable.
const db=process.env.ADMIN_DATABASE_URL??process.env.DATABASE_URL;
const local=process.env.NODE_ENV==='test' && db && ['localhost','127.0.0.1','[::1]'].includes(new URL(db).hostname);
it.skipIf(!local)('orders the current review cut against both direct P3 writer orders without blocking disjoint versions',async()=>{
  const tenant=randomUUID(),user=randomUUID(),versions=[randomUUID(),randomUUID(),randomUUID()];
  const admin=new pg.Client({connectionString:db}),reader=new pg.Client({connectionString:db}),writer=new pg.Client({connectionString:db}),other=new pg.Client({connectionString:db});
  const clients=[admin,reader,writer,other];
  const begin=async(c:pg.Client)=>{
    await c.query('BEGIN ISOLATION LEVEL READ COMMITTED');await c.query('SET LOCAL ROLE finnor_app');
    await c.query("SET LOCAL statement_timeout='8s'");
    await c.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.user_id',$2,true)",[tenant,user]);
    const who=(await c.query('SELECT current_user u,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user')).rows[0];
    expect(who).toEqual({u:'finnor_app',rolsuper:false,rolbypassrls:false});
  };
  const insert=async(c:pg.Client,version:string,state:string)=>String((await c.query(
    'INSERT INTO finnor_os.artifact_reviews(tenant_id,version_id,actor_id,state) VALUES($1,$2,$3,$4) RETURNING id',[tenant,version,user,state])).rows[0].id);
  const latest=async(c:pg.Client,version:string)=>(await c.query(
    'SELECT id,state FROM finnor_os.artifact_reviews WHERE tenant_id=$1 AND version_id=$2 ORDER BY created_at DESC,id DESC LIMIT 1',[tenant,version])).rows[0];
  const pid=async(c:pg.Client)=>Number((await c.query('SELECT pg_backend_pid() id')).rows[0].id);
  const blocked=async(blockedPid:number,holderPid:number)=>{
    const until=Date.now()+5000;
    do{
      const result=await admin.query('SELECT $2::int=ANY(pg_blocking_pids($1::int)) waits',[blockedPid,holderPid]);
      if(result.rows[0].waits)return; await delay(8);
    }while(Date.now()<until);throw Error('Expected exact review-version PostgreSQL lock edge was never observed');
  };
  try{
    await Promise.all(clients.map(c=>c.connect()));
    await admin.query('INSERT INTO finnor_os.tenants(id,client_key,name) VALUES($1,$2,$3)',[tenant,randomUUID(),'Disposable review order']);
    await admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role,status) VALUES($1,$2,$3,'owner','active')",[user,tenant,user+'@review.invalid']);
    for(const version of versions){
      const doc=randomUUID();
      await admin.query("INSERT INTO finnor_os.documents(id,tenant_id,kind,title,created_by) VALUES($1,$2,'workbook','Isolated review order',$3)",[doc,tenant,user]);
      await admin.query("INSERT INTO finnor_os.document_versions(id,tenant_id,document_id,version_ordinal,origin,format,media_type,byte_sha256,size_bytes,created_by) VALUES($1,$2,$3,1,'manual_upload','xlsx','application/octet-stream',repeat('a',64),0,$4)",[version,tenant,doc,user]);
    }
    const [readerPid,writerPid]=await Promise.all([pid(reader),pid(writer)]);
    const v1=versions[0]!,v2=versions[1]!,v3=versions[2]!;
    await begin(writer);const a1=await insert(writer,v1,'approved');await insert(writer,v2,'approved');await writer.query('COMMIT');
    // Commit the reader's decision before allowing the queued direct withdrawal.
    await begin(reader);await lockReviewedArtifactVersionTx(reader,tenant,v1);
    await begin(writer);const pendingWithdrawal=insert(writer,v1,'withdrawn');void pendingWithdrawal.catch(()=>{});
    await blocked(writerPid,readerPid);
    await begin(other);const a3=await insert(other,v3,'approved');await other.query('COMMIT');
    expect(await latest(reader,v1)).toEqual({id:a1,state:'approved'});await reader.query('COMMIT');
    const w1=await pendingWithdrawal;await writer.query('COMMIT');
    await begin(reader);await lockReviewedArtifactVersionTx(reader,tenant,v1);expect(await latest(reader,v1)).toEqual({id:w1,state:'withdrawn'});await reader.query('COMMIT');
    // Reverse the order: a later reader cannot observe the earlier approval.
    await begin(writer);const w2=await insert(writer,v2,'withdrawn');
    await begin(reader);const pendingReader=lockReviewedArtifactVersionTx(reader,tenant,v2);void pendingReader.catch(()=>{});
    await blocked(readerPid,writerPid);
    await begin(other);expect(await latest(other,v3)).toEqual({id:a3,state:'approved'});await other.query('COMMIT');
    await writer.query('COMMIT');await pendingReader;expect(await latest(reader,v2)).toEqual({id:w2,state:'withdrawn'});await reader.query('COMMIT');
  }finally{
    await Promise.allSettled(clients.map(c=>c.end()));
  }
},30_000);
