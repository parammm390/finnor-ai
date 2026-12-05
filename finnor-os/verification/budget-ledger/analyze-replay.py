#!/usr/bin/env python3
"""Independent receipt reconciliation: no production accounting functions imported.

CPU is backend getrusage user+system, never HTTP/query wall time. Named prepared
statements are matched by exact original SQL tag, backend PID and execution order.
Provider evidence is joined to durable rows and signed route responses by identity.
"""
import argparse,collections,csv,datetime,gzip,hashlib,json,pathlib,re,sys

def load(path):
    with open(path) as f:return json.load(f)

def digest(path):
    h=hashlib.sha256()
    with open(path,'rb') as f:
        for block in iter(lambda:f.read(1024*1024),b''):h.update(block)
    return h.hexdigest()

def evidence_hash(value):
    return hashlib.sha256(json.dumps(value,sort_keys=True,separators=(',',':'),ensure_ascii=False).encode()).hexdigest()

def analyze(directory):
    root=pathlib.Path(directory);out={};errors=[]
    queries={};queues=collections.defaultdict(list);transactions=collections.defaultdict(lambda:{'categories':set(),'checkpoint':set(),'ids':[]})
    sql_counts=collections.Counter();lock_intervals=[];shapes=collections.defaultdict(set)
    with open(root/'queries.jsonl') as f:
        for line in f:
            row=json.loads(line);rid=row['id']
            if rid in queries:raise ValueError('DUPLICATE_QUERY_RECEIPT')
            meta={k:row[k] for k in ('id','sqlTagId','phase','category','transaction','pid','error','rowCount','checkpoint')}
            meta['cpuMs']=0.;meta['samples']=0;meta['terminalSamples']=0
            sql=row['sql'];meta['statementType']=re.match(r'\s*(\w+)',sql)[1].upper() if re.match(r'\s*(\w+)',sql) else 'UNKNOWN'
            meta['directCategory']=row['category'];meta['shape']=hashlib.sha256(re.sub(r'\s+',' ',sql).strip().encode()).hexdigest()
            shapes[(row['phase'],meta['shape'])].add(row['category'])
            meta['advisoryLock']=bool(re.search(r'pg_advisory_xact_lock',sql,re.I))
            meta['historicalSum']=bool(re.search(r'llm_calls',sql,re.I) and re.search(r'sum\(',sql,re.I))
            queries[rid]=meta;queues[(row['pid'],row['sqlTagId'])].append(rid)
            if row['transaction'] is not None:
                tx=transactions[row['transaction']];tx['ids'].append(rid)
                if row['category']!='transaction':tx['categories'].add(row['category'])
                if row['checkpoint']:tx['checkpoint'].add(row['checkpoint'])
            if row['phase'] in ('busy','small','capability'):
                intervals=row.get('explicitLockIntervals')
                lock_intervals.extend({'phase':row['phase'],'transaction':row['transaction'],'queryId':x['queryId'],'ms':x['heldMs']} for x in intervals) if intervals is not None else lock_intervals.extend({'phase':row['phase'],'transaction':row['transaction'],'queryId':None,'ms':x} for x in row['lockHeldMs'])
    for q in queues.values():q.sort()
    for tx in transactions.values():
        replacement=None
        if tx['checkpoint']=={'dispatch'}:replacement='admission'
        elif tx['checkpoint']=={'accepted'}:replacement='settlement'
        elif tx['categories']=={'admission'}:replacement='admission'
        elif tx['categories']=={'settlement'}:replacement='settlement'
        if replacement:
            for rid in tx['ids']:
                # Whole real dispatch/acceptance checkpoint includes its required
                # authority/deadline fences. Accounting-only transactions include
                # every BEGIN/context/search_path/timeout/verification/COMMIT.
                if tx['checkpoint'] or queries[rid]['category']=='transaction':queries[rid]['category']=replacement
    prefix=re.compile(r'^\d{4}-\d\d-\d\d .*? \[(\d+)\] ([A-Z]+):  (.*)')
    tag=re.compile(r'/\*budget-recovery:([^:]+):([^:]+):(\d+)\*/')
    usage=re.compile(r'([\d.]+) s user, ([\d.]+) s system, ([\d.]+) s elapsed')
    states={};cursor=collections.Counter();last_pid=None;unmatched=[];sample_count=0
    logfile=root/'postgres.log';opener=open
    if not logfile.exists():logfile=root/'postgres.log.gz';opener=gzip.open
    with opener(logfile,'rt') as f:
        for number,line in enumerate(f,1):
            m=prefix.match(line)
            if m:
                pid=int(m[1]);level=m[2];body=m[3];last_pid=pid
                if level=='LOG' and body.endswith(' STATISTICS'):
                    states[pid]={'event':body[:-11],'cpuMs':None,'elapsedMs':None,'line':number}
                elif level=='STATEMENT' and pid in states:
                    sample=states.pop(pid);match=tag.search(body)
                    if not match:continue
                    key=(pid,int(match[3]));q=queues.get(key,[]);position=cursor[key]
                    if sample['cpuMs'] is None or position>=len(q):
                        unmatched.append({'pid':pid,'sqlTagId':key[1],'line':number,'event':sample['event'],'reason':'NO_RECEIPT_OR_CPU'});continue
                    row=queries[q[position]];row['cpuMs']+=sample['cpuMs'];row['samples']+=1;sample_count+=1
                    if sample['event'] in ('QUERY','EXECUTE MESSAGE'):
                        row['terminalSamples']+=1;cursor[key]+=1
            elif last_pid in states:
                m=usage.search(line)
                if m:states[last_pid]['cpuMs']=(float(m[1])+float(m[2]))*1000;states[last_pid]['elapsedMs']=float(m[3])*1000
    totals=collections.defaultdict(lambda:{'cpuMs':0.,'samples':0,'queries':0,'selects':0,'advisorySelects':0,'historicalSums':0})
    missing=[]
    for row in queries.values():
        if row['phase'] not in ('busy','small','capability','migration'):continue
        t=totals[(row['phase'],row['category'])];t['cpuMs']+=row['cpuMs'];t['samples']+=row['samples'];t['queries']+=1
        t['selects']+=row['statementType']=='SELECT';t['advisorySelects']+=row['advisoryLock'];t['historicalSums']+=row['historicalSum']
        if row['terminalSamples']!=1 and not row['error']:missing.append({k:row[k] for k in ('id','sqlTagId','phase','category','pid','terminalSamples')})
    cpu={'method':'PostgreSQL log_statement_stats backend user+system getrusage; exact tag/PID/order mapping, parse+bind+execute included',
         'transactionAllocation':'All dispatch/accepted checkpoint transaction CPU, including authority and deadline fences, assigned to admission/settlement. Accounting-only transactions include every context and commit query. Other shared transactions disclosed separately.',
         'totals':[dict(phase=p,category=c,**v) for (p,c),v in sorted(totals.items())],
         'sampleCount':sample_count,'unmatchedSamples':unmatched,'unmatchedRequiredReceipts':missing,
         'lockMeasurement':'Explicit lock return to transaction completion, client wall time included; excludes unobserved implicit locks and is not actual wait time. Savepoints may release earlier.',
         'lockIntervals':{'count':len(lock_intervals),'sumMs':sum(x['ms'] for x in lock_intervals),'maxMs':max((x['ms'] for x in lock_intervals),default=0)},
         'lockIntervalsByPhase':{p:{'count':sum(x['phase']==p for x in lock_intervals),'sumMs':sum(x['ms'] for x in lock_intervals if x['phase']==p),'maxMs':max((x['ms'] for x in lock_intervals if x['phase']==p),default=0)} for p in ('busy','small','capability')}}
    for phase in ('busy','small','capability'):
        cpu['lockIntervalsByPhase'][phase]['byAccountingCategory']={}
        for category in ('admission','settlement','handler','transaction'):
            selected=[x for x in lock_intervals if x['phase']==phase and queries.get(x['queryId'],{}).get('category')==category]
            cpu['lockIntervalsByPhase'][phase]['byAccountingCategory'][category]={'count':len(selected),'sumMs':sum(x['ms'] for x in selected),'maxMs':max((x['ms'] for x in selected),default=0)}
    buffers={}
    for phase in ('busy','small','capability'):
        file=root/f'{phase}-query-buffers.json'
        if not file.exists():continue
        groups=collections.defaultdict(lambda:collections.Counter());unmatched_queries=[]
        for row in load(file):
            if row['role'] not in ('finnor_app','finnor_worker'):continue
            match=tag.search(row['query']);meta=queries.get(int(match[3])) if match else None
            if not meta:
                unmatched_queries.append(row['queryid']);category='unmatched'
            else:
                categories=shapes.get((phase,meta['shape']),set())
                category=next(iter(categories)) if len(categories)==1 else 'mixed_same_sql_shape'
            for key in ('calls','rows','shared_blks_hit','shared_blks_read','shared_blks_dirtied','shared_blks_written','temp_blks_read','temp_blks_written'):groups[category][key]+=int(row[key])
        buffers[phase]={'categories':dict(groups),'unmatchedTopLevelQueryIds':unmatched_queries}
    cpu['bufferReads']={'method':'pg_stat_statements reset before each phase; top-level entries only, ordinary app/worker roles. Direct SQL categories; shared context and SQL shapes used in several roles remain separate. Nested statements are excluded to prevent double counting.','phases':buffers}
    (root/'cpu-reconciled.json').write_text(json.dumps(cpu,indent=2)+'\n')
    if unmatched or missing:errors.append('CPU_RECEIPT_RECONCILIATION_FAILED')
    if not (root/'database-exports.json').exists():
        (root/'independent-reconciliation.json').write_text(json.dumps({'status':'FAIL','errors':errors+['NO_DURABLE_EXPORT'],'cpu':cpu},indent=2)+'\n');return
    data=load(root/'database-exports.json');outcomes=load(root/'request-outcomes.json');models=load(root/'model-provider-journal.json');provider=load(root/'provider-journal.json');provenance=load(root/'provenance.json')
    fixture=load(pathlib.Path(__file__).with_name('frozen-recovery-fixture.json'))
    if not provenance['smoke']:
        for phase in ('busy','small','capability'):
            if sum(r['phase']==phase for r in outcomes)!=fixture[phase]['requests']:errors.append({'phase':phase,'error':'FROZEN_OFFERED_POPULATION_MISMATCH'})
        source_check=load(root/'source-validation.json')
        if not source_check['sourceStable'] or source_check['changedSources']:errors.append('SOURCE_CHANGED_DURING_REPLAY')
    ledger=[];calls={r['id']:r for r in data['llm_calls']};model_evidence={r['requestId']:r for r in models}
    model_outcomes=[r for r in outcomes if r['phase'] in ('busy','small')]
    works={r.get('body',{}).get('workId'):r for r in model_outcomes}
    if None in works:errors.append('MISSING_SIGNED_WORK_RESULT')
    if len(works)!=len(model_outcomes):errors.append('SIGNED_WORK_ID_NOT_BIJECTIVE')
    correct={p:sum(r['status']==201 and r.get('onTime') and r.get('body',{}).get('answer',{}).get('readOnly') is True and r.get('body',{}).get('answer',{}).get('intent')=='conversation' and any(e['response']==r.get('body',{}).get('answer',{}).get('spokenSummary') for e in models) for r in outcomes if r['phase']==p) for p in ('busy','small')}
    if len(models)!=len(model_outcomes) or sum(correct.values())!=len(model_outcomes):errors.append('MODEL_DISPATCH_OR_ON_TIME_RESPONSE_COVERAGE_MISMATCH')
    if len(calls)!=len(models) or sum(int(c['input_tokens'] or 0) for c in calls.values())!=sum(e['inputTokens'] for e in models) or sum(int(c['output_tokens'] or 0) for c in calls.values())!=sum(e['outputTokens'] for e in models):errors.append('LOGICAL_USAGE_DIFFERS_FROM_INDEPENDENT_PROVIDER_JOURNAL')
    model_projection=[]
    if 'canonical_llm_daily' in data:
        canonical={(r['tenant_id'],r['accepted_day'][:10]):r for r in data['canonical_llm_daily']}
        if data.get('llm_usage_daily') is not None:
            projection={(r['tenant_id'],r['accepted_day'][:10]):r for r in data['llm_usage_daily']}
            for key in sorted(set(canonical)|set(projection)):
                a=canonical.get(key,{});b=projection.get(key,{})
                fields=('completed_tokens','completed_unknown','completed_calls')
                matches=all(int(a.get(k,0))==int(b.get(k,0)) for k in fields)
                model_projection.append({'tenant':key[0],'acceptedDay':key[1],'canonical':{k:int(a.get(k,0)) for k in fields},'projection':{k:int(b.get(k,0)) for k in fields},'matches':matches})
                if not matches:errors.append({'tenant':key[0],'day':key[1],'error':'MODEL_PROJECTION_MISMATCH'})
        for phase in ('busy','small'):
            rows=[r for (tenant,day),r in canonical.items() if tenant==fixture['identities'][phase+'Tenant']]
            expected={'historical_calls':fixture[phase]['historicalCalls'],'historical_input_tokens':fixture[phase]['historicalCalls']*fixture[phase]['historicalInputTokens'],'historical_output_tokens':fixture[phase]['historicalCalls']*fixture[phase]['historicalOutputTokens']}
            if any(sum(int(r[k]) for r in rows)!=value for k,value in expected.items()):errors.append({'phase':phase,'error':'FROZEN_MODEL_HISTORY_MISMATCH'})
    else:errors.append('CANONICAL_MODEL_HISTORY_AUDIT_MISSING')
    physical=data.get('llm_usage_attempts')
    if physical is None:
        # Baseline has no physical ledger. Logical rows are observable; do not
        # invent attempt IDs or prospective reservations for the old code.
        for call in calls.values():ledger.append({'unit':'tokens','debit_id':call['id'],'attempt_id':None,'tenant_id':call['tenant_id'],'owner_id':None,'accepted_day':None,'cap':None,'provider':call['provider'],'input_tokens':call['input_tokens'],'output_tokens':call['output_tokens'],'submissions':None,'money_usd':None,'state':call['status'],'evidence_id':None,'qualification':'BASELINE_COMPLETED_LOGICAL_ROW_ONLY'})
    else:
        seen_evidence=set();seen_work=set();planner_attempts={a['id']:a for a in data.get('work_planner_attempts',[])}
        for observation in data['llm_usage_settlements']:
            body={'disposition':observation['disposition'],'inputTokens':int(observation['input_tokens']) if observation['input_tokens'] is not None else None,
                  'outputTokens':int(observation['output_tokens']) if observation['output_tokens'] is not None else None,'moneyUsd':observation['money_usd'],
                  'providerRequestId':observation['provider_request_id'],'evidence':observation['evidence']}
            if evidence_hash(body)!=observation['evidence_hash']:errors.append({'attempt':observation['attempt_id'],'error':'MODEL_EVIDENCE_HASH_MISMATCH'})
        for attempt in physical:
            evidence=model_evidence.get(attempt['provider_request_id']);call=calls.get(attempt['call_id']);work=works.get(attempt['work_id'])
            reasons=[]
            if not evidence:reasons.append('NO_INDEPENDENT_PROVIDER_RECEIPT')
            else:
                if attempt['provider_request_id'] in seen_evidence:reasons.append('PROVIDER_RECEIPT_REUSED')
                seen_evidence.add(attempt['provider_request_id'])
                for column,key in [('input_tokens','inputTokens'),('output_tokens','outputTokens')]:
                    if attempt[column] is None or int(attempt[column])!=evidence[key]:reasons.append(f'{column.upper()}_MISMATCH')
                if attempt['accepted_day'][:10]!=evidence['acceptedAt'][:10]:reasons.append('ACCEPTED_DAY_MISMATCH')
            if not call:reasons.append('NO_SELECTED_LOGICAL_RECEIPT')
            else:
                if call['detail'].get('accountingAttemptId')!=attempt['id']:reasons.append('LOGICAL_ATTEMPT_ID_MISMATCH')
                if any(call[x] is None or int(call[x])!=int(attempt[x]) for x in ('input_tokens','output_tokens')):reasons.append('LOGICAL_USAGE_MISMATCH')
            if not work:reasons.append('NO_SIGNED_WORK_OWNER')
            else:
                seen_work.add(attempt['work_id'])
                if attempt['tenant_id']!=fixture['identities'][work['phase']+'Tenant']:reasons.append('MODEL_TENANT_MISMATCH')
                if attempt['applicable_token_cap'] is None or int(attempt['applicable_token_cap'])!=fixture[work['phase']]['dailyTokenCap']:reasons.append('MODEL_CAP_MISMATCH')
                if 'work_planner_attempts' in data:
                    owner=planner_attempts.get(attempt['owner_attempt_id'])
                    if not owner or owner['work_id']!=attempt['work_id'] or owner['tenant_id']!=attempt['tenant_id'] or owner['work_input_id']!=work['body']['workInputId']:reasons.append('MODEL_OWNER_ATTEMPT_MISMATCH')
            if call and call['tenant_id']!=attempt['tenant_id']:reasons.append('LOGICAL_TENANT_MISMATCH')
            if attempt['money_usd'] is not None:reasons.append('MONEY_WITHOUT_PROVIDER_CHARGE')
            if attempt['disposition']!='COMPLETED':reasons.append('UNEXPECTED_ATTEMPT_DISPOSITION')
            if reasons:errors.append({'attempt':attempt['id'],'errors':reasons})
            ledger.append({'unit':'tokens','debit_id':attempt['id'],'attempt_id':attempt['id'],'tenant_id':attempt['tenant_id'],'owner_id':attempt['work_id'] or attempt['run_id'],'owner_attempt_id':attempt['owner_attempt_id'],'accepted_day':attempt['accepted_day'][:10],'cap':attempt['applicable_token_cap'],'provider':attempt['provider'],'input_tokens':attempt['input_tokens'],'output_tokens':attempt['output_tokens'],'submissions':None,'money_usd':attempt['money_usd'],'state':attempt['disposition'],'evidence_id':attempt['provider_request_id'],'qualification':'RECONCILED_CONTROLLED_PROVIDER_USAGE' if not reasons else 'FAILED_RECONCILIATION'})
        if seen_evidence!=set(model_evidence):errors.append('PROVIDER_ATTEMPT_COVERAGE_MISMATCH')
        if seen_work!=set(works):errors.append('SIGNED_WORK_COVERAGE_MISMATCH')
    accepts=[r for r in provider if r.get('acceptedRemoteId')];accepted_by_run={r['ownerRunId']:r for r in accepts}
    if len(accepts)!=len(accepted_by_run):errors.append('DUPLICATE_PROVIDER_CREATE')
    cap_outcomes=[r for r in outcomes if r['phase']=='capability'];runs={r['id']:r for r in data['capability_runs']}
    accepted_correct=0;refused=0;ambiguous=0
    for result in cap_outcomes:
        rid=result['body']['run']['id'];run=runs.get(rid);remote=accepted_by_run.get(rid)
        if not run:errors.append('MISSING_DURABLE_CAPABILITY_RUN');continue
        if run['status']=='SUCCEEDED':
            if remote and result['onTime'] and result['readback']['status']==200 and run['result'].get('remoteId')==remote['acceptedRemoteId']:accepted_correct+=1
            else:errors.append({'run':rid,'error':'INCORRECT_PROVIDER_SUCCESS'})
        elif run['status']=='FAILED' and run['failure_code']=='PROVIDER_DAILY_SUBMISSION_LIMIT':
            refused+=1
            if remote:errors.append({'run':rid,'error':'REFUSED_BUT_SENT'})
        elif run['status']=='UNKNOWN':ambiguous+=1
        else:errors.append({'run':rid,'error':'UNEXPECTED_RUN_OUTCOME','status':run['status'],'failure':run['failure_code']})
    reservations=data.get('provider_budget_reservations')
    if reservations is not None:
        dispatches={r['attempt_id']:r for r in data['provider_budget_dispatches']};links=data['provider_budget_dispatch_debits'];settlements=data['provider_budget_settlements']
        seen_runs=set()
        for observation in settlements:
            dispatch=dispatches.get(observation['attempt_id'])
            body={'attemptId':observation['attempt_id'],'disposition':observation['disposition'],'evidence':observation['evidence'],'providers':[dispatch['provider']] if dispatch else []}
            if evidence_hash(body)!=observation['evidence_digest']:errors.append({'attempt':observation['attempt_id'],'error':'PROVIDER_EVIDENCE_HASH_MISMATCH'})
        for reservation in reservations:
            rid=reservation['owner_id'];remote=accepted_by_run.get(rid);dispatch=dispatches.get(reservation['first_attempt_id']);reasons=[]
            if not remote:reasons.append('DEBIT_WITHOUT_PROVIDER_ACCEPTANCE')
            else:seen_runs.add(rid)
            if not dispatch or dispatch['owner_id']!=rid or dispatch['state']!='accepted':reasons.append('DISPATCH_IDENTITY_MISMATCH')
            if not any(x['reservation_id']==reservation['id'] and x['attempt_id']==reservation['first_attempt_id'] for x in links):reasons.append('DEBIT_LINK_MISSING')
            if not any(reservation['id'] in x['reservation_ids'] and x['disposition']=='accepted' for x in settlements):reasons.append('SETTLEMENT_MISSING')
            if reservation['state']!='settled' or reservation['unit']!='submissions':reasons.append('DEBIT_STATE_OR_UNIT_MISMATCH')
            if int(reservation['cap'])!=fixture['capability']['dailySubmissionCap']:reasons.append('PROVIDER_CAP_MISMATCH')
            if reservation['tenant_id']!=fixture['identities']['busyTenant']:reasons.append('PROVIDER_TENANT_MISMATCH')
            run=runs.get(rid)
            if run:
                accepted=(datetime.datetime.fromisoformat(run['deadline_at'].replace('Z','+00:00'))-datetime.timedelta(milliseconds=run['request']['timeoutMs'])).date().isoformat()
                if reservation['accepted_day'][:10]!=accepted or dispatch and dispatch['accepted_day'][:10]!=accepted:reasons.append('ORIGINAL_ACCEPTED_DAY_MISMATCH')
            delivery=[]
            if dispatch:
                proof=dispatch['evidence']
                delivery=[a for a in data['job_delivery_attempts'] if a['tenant_id']==reservation['tenant_id'] and a['job_id']==proof.get('jobId') and a['claim_token']==proof.get('claimToken') and int(a['claim_fence'])==proof.get('claimFence')]
                if len(delivery)!=1:reasons.append('PROVIDER_DELIVERY_ATTEMPT_MISMATCH')
                if run and dispatch['request_digest']!=run['request_digest']:reasons.append('PROVIDER_REQUEST_DIGEST_MISMATCH')
            if int(reservation['quantity'])!=1:reasons.append('DEBIT_QUANTITY_MISMATCH')
            if reasons:errors.append({'reservation':reservation['id'],'errors':reasons})
            ledger.append({'unit':reservation['unit'],'debit_id':reservation['id'],'attempt_id':reservation['first_attempt_id'],'tenant_id':reservation['tenant_id'],'owner_id':rid,'owner_attempt_id':delivery[0]['id'] if len(delivery)==1 else None,'accepted_day':reservation['accepted_day'][:10],'cap':reservation['cap'],'provider':reservation['provider'],'input_tokens':None,'output_tokens':None,'submissions':reservation['quantity'],'money_usd':None,'state':reservation['state'],'evidence_id':remote['acceptedRemoteId'] if remote else None,'qualification':'RECONCILED_CONTROLLED_PROVIDER_ACCEPTANCE' if not reasons else 'FAILED_RECONCILIATION'})
        if seen_runs!=set(accepted_by_run):errors.append('ACCEPTED_PROVIDER_WITHOUT_DEBIT')
    # The aggregate includes both consumed reservations and unspent disjoint
    # grants. Legacy adoption overlaps the opening balance and is never counted
    # as a second debit. This calculation imports no production accounting code.
    counters={r['bucket_key']:int(r['count']) for r in data['api_rate_limits']}
    opening=collections.Counter();fresh=collections.Counter();free=collections.Counter()
    def budget_key(r):return f"budget:{r['tenant_id']}:{r['provider']}:{r['metric']}:{r['accepted_day'][:10]}"
    for row in data.get('provider_budget_opening_balances') or []:opening[budget_key(row)]+=int(row['quantity'])
    quota_balances=[];grant_balances=[]
    if reservations is not None:
        for row in reservations:
            key=budget_key(row)
            if not row.get('legacy_adopted',False) and row['state']!='released':fresh[key]+=int(row['quantity'])
            marker_key=key.replace('budget:','budget-reservation:',1)+':'+row['reservation_key']
            marker=counters.get(marker_key);minimum=0 if row['state']=='released' else int(row['quantity'])
            if marker is None or (marker<minimum if row.get('legacy_adopted',False) else marker!=minimum):errors.append({'reservation':row['id'],'error':'LEGACY_MARKER_CONSISTENCY_FAILED','markerCount':marker,'expected':minimum})
        for row in data.get('provider_budget_grants') or []:
            free[budget_key(row)]+=int(row['remaining'])
            bound=sum(int(r['quantity']) for r in reservations if r.get('grant_id')==row['id'])
            expected=int(row['remaining'])+int(row['reclaimed'])+bound
            matches=int(row['capacity'])==expected
            grant_balances.append({'grantId':row['id'],'capacity':int(row['capacity']),'remaining':int(row['remaining']),'reclaimed':int(row['reclaimed']),'boundQuantity':bound,'matches':matches})
            if not matches:errors.append({'grant':row['id'],'error':'GRANT_CAPACITY_CONSERVATION_FAILED'})
        for key in sorted(set(opening)|set(fresh)|set(free)|{k for k in counters if k.startswith('budget:')}):
            expected=opening[key]+fresh[key]+free[key];actual=counters.get(key,0);matches=actual==expected
            quota_balances.append({'bucket':key,'counter':actual,'opening':opening[key],'freshUnreleasedReservations':fresh[key],'freeGrants':free[key],'expected':expected,'matches':matches})
            if not matches:errors.append({'bucket':key,'error':'QUOTA_COUNTER_CONSERVATION_FAILED'})
            if actual>fixture['capability']['dailySubmissionCap']:errors.append({'bucket':key,'error':'FROZEN_HARD_QUOTA_EXCEEDED'})
    else:
        evidence_by_day=collections.Counter(r['acceptedDay'] for r in accepts)
        for day,expected in evidence_by_day.items():
            key=f"budget:{fixture['identities']['busyTenant']}:{fixture['capability']['provider']}:capability_submissions:{day}"
            actual=counters.get(key,0);matches=actual==expected
            quota_balances.append({'bucket':key,'counter':actual,'independentProviderAcceptances':expected,'matches':matches})
            if not matches:errors.append({'bucket':key,'error':'BASELINE_QUOTA_RECEIPT_MISMATCH'})
    correct['capability']=accepted_correct
    costs={p:next((x['cpuMs'] for x in cpu['totals'] if x['phase']==p and x['category']=='admission'),0) for p in ('busy','small','capability')}
    counts={'signedModelOutcomes':len(model_outcomes),'modelProviderAttempts':len(models),'logicalCalls':len(calls),'physicalModelDebits':len(physical) if physical is not None else None,
            'inputTokensFromProvider':sum(x['inputTokens'] for x in models),'outputTokensFromProvider':sum(x['outputTokens'] for x in models),
            'providerCreateAttempts':len([x for x in provider if x['method']=='POST']),'providerAccepted':len(accepts),'providerHttpReads':len([x for x in provider if x['method']=='GET']),
            'providerDebitRows':len(reservations) if reservations is not None else None,'correctAuthorizedOnTime':correct,'quotaRefusals':refused,'ambiguousRuns':ambiguous,
            'queueDeliveries':len(data['job_delivery_attempts']),'queueRetries':sum(max(0,int(x['attempts'])-1) for x in data['jobs']),
            'heldSubmissionUnits':sum(int(x['quantity']) for x in reservations or [] if x['state']=='reserved'),'settledSubmissionUnits':sum(int(x['quantity']) for x in reservations or [] if x['state']=='settled'),
            'freeGrantUnits':sum(int(x['remaining']) for x in data.get('provider_budget_grants') or []),'reclaimedGrantUnits':sum(int(x['reclaimed']) for x in data.get('provider_budget_grants') or []),
            'modelSettlementObservations':len(data.get('llm_usage_settlements') or []),'providerSettlementObservations':len(data.get('provider_budget_settlements') or []),
            'ledgerRows':len(ledger),'moneyUnknownRows':sum(x['money_usd'] is None for x in ledger)}
    columns=['unit','debit_id','attempt_id','tenant_id','owner_id','owner_attempt_id','accepted_day','cap','provider','input_tokens','output_tokens','submissions','money_usd','state','evidence_id','qualification']
    with open(root/'debit-ledger.csv','w',newline='') as f:
        writer=csv.DictWriter(f,fieldnames=columns);writer.writeheader();writer.writerows(ledger)
    result={'schema':'finnor.budget-recovery-independent-reconciliation.v1','status':'PASS' if not errors else 'FAIL','errors':errors,'fixtureHash':provenance['fixtureHash'],'harnessRevision':provenance.get('harnessRevision'),'source':provenance['source'],'smoke':provenance['smoke'],
            'scope':'Fresh fixture only. Exact provider evidence, durable accounting and signed readback independently joined; no production accounting code imported. Money remains unknown without explicit provider charge evidence.',
            'counts':counts,'admissionCpuMsPerCorrectAuthorizedDispatch':{p:costs[p]/correct[p] if correct[p] else None for p in costs},
            'modelProjectionAudit':model_projection,'quotaConservation':quota_balances,'grantConservation':grant_balances,
            'cpuReconciliation':{'unmatchedSamples':len(unmatched),'unmatchedRequiredReceipts':len(missing)},
            'files':{name:digest(root/name) for name in ('database-exports.json','model-provider-journal.json','provider-journal.json','request-outcomes.json','queries.jsonl','debit-ledger.csv','cpu-reconciled.json')}}
    (root/'independent-reconciliation.json').write_text(json.dumps(result,indent=2)+'\n')
    print(json.dumps(result,indent=2))
    if errors:raise SystemExit(1)

if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('directory');args=parser.parse_args();analyze(args.directory)
