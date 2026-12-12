// Replay the ordinary guard ingress with real independent S6 evidence. Only the
// last-hop HTTP reply for a disposable command is replaced; nothing is forwarded.
import {strict as assert} from 'node:assert';
import {z} from 'zod';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {applyVerifiedObservation} from '../../packages/capability-evolution/src/upgrade-frontier-guard.mjs';
import {byteDigest,RefSchema} from '../../packages/capability-evolution/src/contracts';

const capturedCommand=z.object({body:z.unknown(),operation:z.string()});
const genuineReply=z.object({ref:RefSchema,receipt:z.object({sequence:z.number().int().positive()}).passthrough()}).passthrough();

export async function rejectUnconfirmedDeliveries(input:{
    root:string; plan:{revocation:unknown;hold:unknown}; observation:unknown; genuine:unknown; otherReceipt:unknown;
    publicKey:string; sign:(plan:unknown)=>unknown; hold:boolean;
}) {
    const {plan}=input, genuine=genuineReply.parse(input.genuine), captured:Array<z.infer<typeof capturedCommand>>=[], id=randomUUID(), token=randomUUID();
    const tokenPath=resolve(input.root,'test-guard-token-'+id), planPath=resolve(input.root,'test-guard-plan-'+id);
    let reply:unknown;
    const server=createServer(async(req,res)=>{
        if(req.method!=='POST'||req.url!=='/command'||req.headers.authorization!=='Bearer '+token){
            res.writeHead(400);res.end();return;
        }
        let raw='';for await(const piece of req)raw+=piece;
        try{captured.push(capturedCommand.parse(JSON.parse(raw)));}
        catch{res.writeHead(400);res.end();return;}
        const denied=input.hold&&captured.length===1;
        res.writeHead(denied?409:200,{'content-type':'application/json'});
        res.end(JSON.stringify(denied?{code:'S8_FRONTIER_CUT_CONFLICT'}:reply));
    });
    await new Promise<void>((done,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',done);});
    try{
        const address=server.address();assert(address&&typeof address==='object');
        await writeFile(tokenPath,token,{mode:0o600});
        const config={...plan,serviceOrigin:'http://127.0.0.1:'+address.port,promoterTokenPath:tokenPath,promoterTokenSha256:byteDigest(token)};
        await writeFile(planPath,JSON.stringify(input.sign(config)),{mode:0o600});
        const {receipt,...withoutReceipt}=genuine;
        const other={...genuine,receipt:input.otherReceipt};
        const badReference={...genuine,ref:{...genuine.ref,id:'unrelated-result'}};
        const changed={...genuine,receipt:{...receipt,sequence:receipt.sequence+1}};
        const cases={missing_receipt:withoutReceipt,different_signed_receipt:other,different_reference:badReference,changed_signed_fields:changed};
        for(const [name,result] of Object.entries(cases)){
            reply=result;captured.length=0;
            await assert.rejects(applyVerifiedObservation(planPath,input.publicKey,input.observation),
                {code:'S8_FRONTIER_GUARD_DISPOSITION_RECEIPT_UNCONFIRMED'},name);
            assert.deepEqual(captured.map(c=>c.body),input.hold?[plan.revocation,plan.hold]:[plan.revocation]);
            assert(captured.every(c=>c.operation==='REVOKE'));
        }
        return Object.keys(cases);
    }finally{await new Promise<void>((done,reject)=>server.close(err=>err?reject(err):done()));}
}
