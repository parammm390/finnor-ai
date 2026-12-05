#!/usr/bin/env python3
"""Protocol CPU diagnostics for two statements, from existing trace bytes only."""
import argparse,collections,gzip,hashlib,json,math,pathlib,re
TARGETS={'llm-admission-v1','llm-attempt-reserve-v1','llm-first-admission-v1'}

def run(directory):
    root=pathlib.Path(directory);query=root/'queries.jsonl';opener=open
    if not query.exists():query=root/'queries.jsonl.gz';opener=gzip.open
    queues=collections.defaultdict(list)
    with opener(query,'rt') as stream:
        for line in stream:
            row=json.loads(line)
            if row.get('preparedName') not in TARGETS:continue
            queues[(row['pid'],row['sqlTagId'])].append({'id':row['id'],'phase':row['phase'],'name':row['preparedName'],'sqlSha256':row['sqlSha256'],'events':collections.Counter(),'eventCounts':collections.Counter(),'terminal':0})
    for queue in queues.values():queue.sort(key=lambda row:row['id'])
    prefix=re.compile(r'^\d{4}-\d\d-\d\d .*? \[(\d+)\] ([A-Z]+):  (.*)');tag=re.compile(r'/\*budget-recovery:([^:]+):([^:]+):(\d+)\*/');usage=re.compile(r'([\d.]+) s user, ([\d.]+) s system, ([\d.]+) s elapsed')
    states={};cursor=collections.Counter();last_pid=None
    log=root/'postgres.log';opener=open
    if not log.exists():log=root/'postgres.log.gz';opener=gzip.open
    with opener(log,'rt') as stream:
        for line in stream:
            match=prefix.match(line)
            if match:
                pid=int(match[1]);level=match[2];body=match[3];last_pid=pid
                if level=='LOG' and body.endswith(' STATISTICS'):states[pid]={'event':body[:-11],'cpuMs':None}
                elif level=='STATEMENT' and pid in states:
                    sample=states.pop(pid);matched=tag.search(body)
                    if not matched:continue
                    key=(pid,int(matched[3]))
                    if key not in queues:continue
                    position=cursor[key]
                    if sample['cpuMs'] is None or position>=len(queues[key]):raise ValueError('PREPARED_RECEIPT_MISMATCH')
                    row=queues[key][position];row['events'][sample['event']]+=sample['cpuMs'];row['eventCounts'][sample['event']]+=1
                    if sample['event'] in ('QUERY','EXECUTE MESSAGE'):row['terminal']+=1;cursor[key]+=1
            elif last_pid in states:
                match=usage.search(line)
                if match:states[last_pid]['cpuMs']=(float(match[1])+float(match[2]))*1000
    groups={name:{'queries':0,'backends':set(),'sqlSha256':set(),'cpuMs':collections.Counter(),'eventCounts':collections.Counter(),'byExecutionOrdinal':collections.defaultdict(lambda:{'queries':0,'cpuMs':collections.Counter(),'eventCounts':collections.Counter()})} for name in TARGETS}
    for key,queue in queues.items():
        for ordinal,row in enumerate(queue,1):
            if row['terminal']!=1:raise ValueError('MISSING_TERMINAL_EXECUTION')
            if row['phase']!='busy':continue
            group=groups[row['name']];group['queries']+=1;group['backends'].add(key[0]);group['sqlSha256'].add(row['sqlSha256']);group['cpuMs'].update(row['events']);group['eventCounts'].update(row['eventCounts'])
            bucket='first_5_per_backend' if ordinal<=5 else 'later_per_backend';entry=group['byExecutionOrdinal'][bucket];entry['queries']+=1;entry['cpuMs'].update(row['events']);entry['eventCounts'].update(row['eventCounts'])
    groups={name:group for name,group in groups.items() if group['queries']}
    cost=json.loads((root/'query-costs-v2.json').read_text())
    for name,group in groups.items():
        expected=sum(row['cpuMs'] for row in cost['groups'] if row['phase']=='busy' and row['category']=='admission' and row['sqlSha256'] in group['sqlSha256'])
        observed=sum(group['cpuMs'].values())
        if not math.isclose(expected,observed,rel_tol=1e-12,abs_tol=1e-7):raise ValueError('STATEMENT_CPU_TOTAL_MISMATCH')
        group['backendCount']=len(group.pop('backends'));group['sqlSha256']=sorted(group['sqlSha256']);group['totalCpuMs']=observed;group['cpuMsPerQuery']=observed/group['queries'];group['matchesPriorCostAudit']=True
    reconciliation=json.loads((root/'independent-reconciliation.json').read_text())
    result={'schema':'finnor.budget-protocol-cpu-diagnostic.v2','source':reconciliation['source'],'sourceQualificationWarning':reconciliation.get('sourceQualificationWarning'),'diagnosticScriptSha256':hashlib.sha256(pathlib.Path(__file__).read_bytes()).hexdigest(),'qualification':'Private diagnostic from an unchanged existing raw trace. Exact SQL tag/PID/order identifies each execution; prepared names only select the requested statements. Bind-message CPU includes binding/planning work and is not a standalone measurement of planner CPU. Execute-message CPU includes trigger, foreign-key, SPI and nested planning work. First-five/later buckets are observed positions, not evidence of a selected plan strategy.','groups':groups}
    (root/'query-protocol-costs-v2.json').write_text(json.dumps(result,indent=2)+'\n');print(json.dumps(result,indent=2))

if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('directory');run(p.parse_args().directory)
