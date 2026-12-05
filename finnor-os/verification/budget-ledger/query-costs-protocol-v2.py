#!/usr/bin/env python3
"""Private SQL cost diagnostics from the same immutable corrected trace.

This is not a new timing experiment. The protocol matcher follows the frozen
reconciler and must reproduce every corrected phase/category CPU total before
any SQL cost breakdown is emitted.
"""
import argparse,collections,gzip,hashlib,importlib.util,json,math,pathlib,re
HERE=pathlib.Path(__file__).resolve().parent
spec=importlib.util.spec_from_file_location('offline',HERE/'offline-attribution-v2.py');offline=importlib.util.module_from_spec(spec);spec.loader.exec_module(offline)

def run(directory):
    root=pathlib.Path(directory);expected=offline.load(root/'cpu-reconciled.json')
    rows={};queues=collections.defaultdict(list);txs=collections.defaultdict(lambda:{'categories':set(),'checkpoints':set()});texts={}
    query_file=root/'queries.jsonl';open_queries=open
    if not query_file.exists():query_file=root/'queries.jsonl.gz';open_queries=gzip.open
    with open_queries(query_file,'rt') as stream:
        for line in stream:
            row=json.loads(line);rid=row['id'];sha=row.get('sqlSha256') or hashlib.sha256(row['sql'].encode()).hexdigest();texts[sha]=row['sql']
            rows[rid]={'phase':row['phase'],'category':row['category'],'transaction':row['transaction'],'sha':sha,'cpuMs':0.,'samples':0,'terminal':0,'error':row['error']}
            queues[(row['pid'],row['sqlTagId'])].append(rid)
            if row['transaction'] is not None:
                tx=txs[row['transaction']]
                if row['category']!='transaction':tx['categories'].add(row['category'])
                if row['checkpoint']:tx['checkpoints'].add(row['checkpoint'])
    for queue in queues.values():queue.sort()
    for row in rows.values():
        tx=txs.get(row['transaction'],{'categories':set(),'checkpoints':set()})
        row['category']=offline.final_allocation(row['category'],tx['categories'],tx['checkpoints'])
    prefix=re.compile(r'^\d{4}-\d\d-\d\d .*? \[(\d+)\] ([A-Z]+):  (.*)');tag=re.compile(r'/\*budget-recovery:([^:]+):([^:]+):(\d+)\*/');usage=re.compile(r'([\d.]+) s user, ([\d.]+) s system, ([\d.]+) s elapsed')
    states={};cursor=collections.Counter();last_pid=None;unmatched=[];protocol_cpu=collections.Counter();protocol_count=collections.Counter()
    log=root/'postgres.log';open_log=open
    if not log.exists():log=root/'postgres.log.gz';open_log=gzip.open
    with open_log(log,'rt') as stream:
        for number,line in enumerate(stream,1):
            match=prefix.match(line)
            if match:
                pid=int(match[1]);level=match[2];body=match[3];last_pid=pid
                if level=='LOG' and body.endswith(' STATISTICS'):states[pid]={'event':body[:-11],'cpuMs':None}
                elif level=='STATEMENT' and pid in states:
                    sample=states.pop(pid);matched=tag.search(body)
                    if not matched:continue
                    key=(pid,int(matched[3]));queue=queues.get(key,[]);position=cursor[key]
                    if sample['cpuMs'] is None or position>=len(queue):unmatched.append(number);continue
                    row=rows[queue[position]];row['cpuMs']+=sample['cpuMs'];row['samples']+=1
                    protocol_key=(row['phase'],row['category'],row['sha'],sample['event']);protocol_cpu[protocol_key]+=sample['cpuMs'];protocol_count[protocol_key]+=1
                    if sample['event'] in ('QUERY','EXECUTE MESSAGE'):row['terminal']+=1;cursor[key]+=1
            elif last_pid in states:
                match=usage.search(line)
                if match:states[last_pid]['cpuMs']=(float(match[1])+float(match[2]))*1000
    groups=collections.defaultdict(lambda:{'cpuMs':0.,'queries':0,'samples':0});totals=collections.defaultdict(float);missing=[]
    for rid,row in rows.items():
        if row['phase'] not in ('busy','small','capability','migration'):continue
        key=(row['phase'],row['category'],row['sha']);group=groups[key];group['cpuMs']+=row['cpuMs'];group['queries']+=1;group['samples']+=row['samples'];totals[key[:2]]+=row['cpuMs']
        if row['terminal']!=1 and not row['error']:missing.append(rid)
    if unmatched or missing:raise ValueError(f'CPU_MATCHER_DISAGREEMENT:{len(unmatched)}:{len(missing)}')
    expected_totals={(x['phase'],x['category']):x['cpuMs'] for x in expected['totals']}
    for key in set(totals)|set(expected_totals):
        if not math.isclose(totals[key],expected_totals.get(key,0),rel_tol=1e-12,abs_tol=1e-7):raise ValueError(f'CORRECTED_CPU_TOTAL_MISMATCH:{key}')
    result={'schema':'finnor.budget-query-protocol-costs.v2','qualification':'Private diagnostic only. Same raw PostgreSQL CPU, exact tags/PIDs/execution order and corrected receipt categories. Every corrected phase/category total matched before grouping by SQL source hash. No new timing experiment. Protocol-stage CPU is inclusive; no nested FK or trigger CPU decomposition is available.','measurementRevision':expected.get('measurementRevision'),'correctedCpuSha256':offline.sha_file(root/'cpu-reconciled.json'),'diagnosticSourceSha256':offline.sha_file(__file__),'groups':[{'phase':phase,'category':category,'sqlSha256':sha,'sql':texts[sha],**group,'protocolCpuMs':{event:cpu for (p,c,s,event),cpu in protocol_cpu.items() if (p,c,s)==(phase,category,sha)},'protocolSamples':{event:count for (p,c,s,event),count in protocol_count.items() if (p,c,s)==(phase,category,sha)},'cpuMsPerQuery':group['cpuMs']/group['queries']} for (phase,category,sha),group in sorted(groups.items(),key=lambda item:-item[1]['cpuMs'])]}
    (root/'query-costs-protocol-v2.json').write_text(json.dumps(result,indent=2)+'\n')
    print(json.dumps({'verified':True,'largestBusyAdmissionGroups':[x for x in result['groups'] if x['phase']=='busy' and x['category']=='admission'][:12],'largestProviderAdmissionGroups':[x for x in result['groups'] if x['phase']=='capability' and x['category']=='admission'][:10]},indent=2))

if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('directory');run(p.parse_args().directory)
