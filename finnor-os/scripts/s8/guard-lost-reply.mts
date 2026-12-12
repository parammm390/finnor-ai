/** Loopback-only SHADOW fixture. A genuine owner 200 is read to its end before
 * the client connection is severed. No substitute receipt is ever produced. */
import {strict as assert} from 'node:assert';
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {z} from 'zod';
const command = z.object({operation:z.literal('REVOKE'),
    requestId:z.string().regex(/^conditional-(rollback|hold):[0-9a-f]{64}$/),body:z.unknown()});
const outcome = z.object({generation:z.number().int().positive(),state:z.literal('REVOKED'),
    restored:z.object({id:z.string()}).nullable(),receipt:z.object({sequence:z.number().int().positive()}).passthrough()}).passthrough();
const signedRead = z.object({active:z.string().nullable(),generation:z.number().int().positive(),
    page:z.object({complete:z.literal(true), sequence:z.number().int().nonnegative()}),
    history:z.array(z.object({requestId:z.string(),operation:z.string(),digest:z.string()})),
    uses:z.array(z.object({useId:z.string(),status:z.string()}))});
const digest=(s:string)=>createHash('sha256').update(s).digest('hex');
type Reply={id:string, requestDigest:string, commandBody:unknown, body:unknown};
export async function startGuardLossProbe(endpoint:()=>string,token:string){
    let dropFor:string|null=null, lost:Reply|undefined;
    const received:Array<{id:string,status:number,requestDigest:string}>=[];
    const server=createServer(async(req,res)=>{
        try {
            if(req.method!=='POST'||req.url!=='/command'||req.headers.authorization!=='Bearer '+token){
                res.writeHead(400);res.end();return;
            }
            // Restrict both ends to the ephemeral authorized test lifecycle.
            const target=new URL(endpoint());
            if(target.origin!==endpoint()||target.protocol!=='http:'||target.hostname!=='127.0.0.1'||!target.port)
                throw Error('DISPOSABLE_LOOPBACK_LIFECYCLE_REQUIRED');
            let count=0;const chunks:Buffer[]=[];
            for await(const piece of req){const b=Buffer.from(piece);count+=b.length;if(count>32768)throw Error('FIXTURE_SIZE');chunks.push(b);}
            const raw=Buffer.concat(chunks),{requestId,body:commandBody}=command.parse(JSON.parse(raw.toString('utf8'))),requestDigest=digest(raw.toString('utf8'));
            const actual=await fetch(target.origin+'/command',{method:'POST',redirect:'error',signal:AbortSignal.timeout(18000),
                headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:raw.toString('utf8')});
            const answer=await actual.text();
            received.push({id:requestId,status:actual.status,requestDigest});
            if(dropFor&&requestId.startsWith(dropFor)&&actual.status===200){
                const decoded=JSON.parse(answer);outcome.parse(decoded);
                lost={id:requestId,requestDigest,commandBody,body:decoded};dropFor=null;
                res.destroy();return;
            }
            res.writeHead(actual.status,{'content-type':'application/json'});res.end(answer);
        } catch { if(!res.destroyed&&!res.writableEnded){res.writeHead(502);res.end('{"code":"FIXTURE_RELAY_FAILED"}');} }
    });
    await new Promise<void>((ok,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',ok);});
    const a=server.address();assert(a&&typeof a==='object');
    return {origin:'http://127.0.0.1:'+a.port,close:()=>new Promise<void>((ok,fail)=>server.close(e=>e?fail(e):ok())),
        async recover(input:{kind:'rollback'|'hold';invoke:()=>Promise<unknown>;read:()=>Promise<unknown>;restart:()=>Promise<void>;
            generation:number;active:string|null;pendingUse:string;}) {
            assert.equal(dropFor,null);lost=undefined;received.length=0;
            dropFor='conditional-'+input.kind+':';
            // This process must not report any confirmed result on a lost response.
            await assert.rejects(input.invoke);
            const loss=lost as Reply|undefined;
            assert(loss,'No genuine successful reply was lost');
            const first=outcome.parse(loss.body);
            assert.equal(first.generation,input.generation);assert.equal(first.restored?.id??null,input.active);
            const traceBefore=received.slice();
            const journalMark=async()=>{
                const r=signedRead.parse(await input.read());
                assert.equal(r.generation,input.generation);assert.equal(r.active,input.active);
                assert.equal(r.uses.find(u=>u.useId===input.pendingUse)?.status,'PINNED_PENDING');
                const matching=r.history.filter(e=>e.operation==='REVOKE'&&e.requestId===loss.id);
                assert.equal(matching.length,1);
                return {sequence:r.page.sequence,entryDigest:matching[0]!.digest,generation:r.generation,active:r.active,
                    statusOfOriginalUse:r.uses.find(u=>u.useId===input.pendingUse)!.status,matchingEntries:matching.length};
            };
            const committed=await journalMark();
            await input.restart();const restarted=await journalMark();assert.deepEqual(restarted,committed);
            const recovered=z.object({disposition:z.enum(['RECORDED_ROLLBACK','RECORDED_HOLD']),requestId:z.string(),receipt:z.unknown()})
                .parse(await input.invoke());
            assert.equal(recovered.disposition,input.kind==='rollback'?'RECORDED_ROLLBACK':'RECORDED_HOLD');
            assert.equal(recovered.requestId,loss.id);assert.deepEqual(recovered.receipt,loss.body);
            const afterRetry=await journalMark();assert.deepEqual(afterRetry,committed);
            const repeated=received.slice(traceBefore.length);
            // A hold can require one genuine 409 on each try. A rollback can never
            // send a fallback hold merely because its successful reply was lost.
            const beforeIds=traceBefore.map(r=>r.id.split(':')[0]);
            const valid=input.kind==='hold'?['conditional-rollback','conditional-hold']:['conditional-rollback'];
            assert.deepEqual(beforeIds,valid);
            const repeatedSuccess=repeated.filter(r=>r.status===200);
            assert.deepEqual(repeatedSuccess,[{id:loss.id,status:200,requestDigest:loss.requestDigest}]);
            if(input.kind==='hold'){
                assert.equal(traceBefore[0]!.status,409);assert.equal(repeated.length,2);
                assert.equal(repeated[0]!.id,traceBefore[0]!.id);assert.equal(repeated[0]!.requestDigest,traceBefore[0]!.requestDigest);
                assert.notEqual(repeated[0]!.status,200);
            }else assert.equal(repeated.length,1);
            return {kind:input.kind,lostAfterOriginal200:true,originalClientConfirmed:false,ownerEpochsChecked:2,
                generation:input.generation,active:input.active,oneJournalTransition:true,
                journalSequence:committed.sequence,entryDigest:committed.entryDigest,s6Sequence:first.receipt.sequence,
                ownerReadbacks:[committed,restarted,afterRetry],signedCommandBody:loss.commandBody,
                originalOwnerAnswer:loss.body,recoveredOwnerAnswer:recovered.receipt,
                identicalOriginalReply:true,unchangedPendingUse:true,attempts:[...traceBefore,...repeated]};
        }};
}
