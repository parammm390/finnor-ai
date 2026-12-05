#!/usr/bin/env python3
"""Correct accounting labels offline, preserving the executed harness and inputs.

The frozen profiler mistakes an INSERT into llm_calls that reads
llm_usage_attempts for pre-provider admission. This postprocessor changes that
semantic label, then runs the unchanged frozen reconciler on a derived receipt
stream. It also attributes pg_stat_statements rows by conservative lexical SQL
shape because PostgreSQL's recorded text omits the recorder's comments.
"""
import argparse, collections, contextlib, gzip, hashlib, importlib.util, io, json, math, pathlib, re, shutil, sys

REVISION = '2026-12-05-offline-admission-cte-v3'
HERE = pathlib.Path(__file__).resolve().parent
COUNTERS = ('calls','rows','shared_blks_hit','shared_blks_read','shared_blks_dirtied','shared_blks_written','temp_blks_read','temp_blks_written')
LEXEMES = re.compile(r'''(?P<comment>/\*.*?\*/|--[^\n]*)|(?P<string>(?:E|U&)?'(?:''|[^'])*')|(?P<quoted>"(?:""|[^"])*")|(?P<parameter>\$\d+)|(?P<number>\b\d+(?:\.\d*)?(?:e[+-]?\d+)?\b)|(?P<word>[a-z_][a-z_0-9$]*)|(?P<symbol>[^\s])''',re.I|re.S)

def load(path):
    with pathlib.Path(path).open() as stream:return json.load(stream)

def sha_file(path):
    result=hashlib.sha256()
    with pathlib.Path(path).open('rb') as stream:
        for block in iter(lambda:stream.read(1024*1024),b''):result.update(block)
    return result.hexdigest()

def normalize_sql(sql):
    """Ignore comments, layout, parameter numbering and scalar literal values.

    Preserve identifiers (including quoted case), operators and token order.
    This is deliberately not a SQL equivalence theorem. Unmatched shapes and
    shapes observed in several accounting categories remain unallocated.
    """
    tokens=[]
    for match in LEXEMES.finditer(sql):
        kind=match.lastgroup;value=match.group()
        if kind=='comment':continue
        if kind in ('string','parameter','number') or kind=='word' and value.lower() in ('true','false','null'):tokens.append('<value>')
        elif kind=='word':tokens.append(value.lower())
        else:tokens.append(value)
    return tuple(tokens)

def insert_target(sql):
    tokens=normalize_sql(sql)
    if len(tokens)<3 or tokens[:2]!=('insert','into'):return None
    target=tokens[2].strip('"')
    if len(tokens)>4 and tokens[3]=='.':target=tokens[4].strip('"')
    return target

def _parenthesized(tokens,position):
    """Return one balanced SQL token group; literal/comment contents are opaque."""
    if position>=len(tokens) or tokens[position]!='(':return None
    depth=1
    for end in range(position+1,len(tokens)):
        if tokens[end]=='(':depth+=1
        elif tokens[end]==')':depth-=1
        if depth==0:return tokens[position+1:end],end+1
    return None

def admission_cte_targets(sql):
    """Recognize the concrete combined first-admission statement structurally.

    Four ordered CTEs contain policy/eligibility reads and exactly two INSERT
    targets. The outer query is a readback. Names, targets and operation kinds
    are explicit; a mere reference to an attempt table is insufficient. This
    deliberately is not a general SQL parser. Unknown named admission forms
    are rejected by the receipt guard below rather than silently misallocated.
    """
    tokens=normalize_sql(sql)
    if tokens and tokens[-1]==';':tokens=tokens[:-1]
    if not tokens or tokens[0]!='with' or ';' in tokens:return None
    position=1;ctes=[]
    while position<len(tokens):
        name=tokens[position];position+=1
        if name.startswith('"'):name=name[1:-1].replace('""','"')
        if position<len(tokens) and tokens[position]=='(':
            group=_parenthesized(tokens,position)
            if group is None:return None
            _,position=group
        if position>=len(tokens) or tokens[position]!='as':return None
        position+=1
        if tokens[position:position+2]==('not','materialized'):position+=2
        elif tokens[position:position+1]==('materialized',):position+=1
        group=_parenthesized(tokens,position)
        if group is None:return None
        body,position=group;ctes.append((name,body))
        if position<len(tokens) and tokens[position]==',':position+=1;continue
        break
    if [name for name,_ in ctes]!=['policy','eligible','invocation','attempt']:return None
    tail=tokens[position:]
    forbidden={'insert','update','delete','merge','call','copy','truncate'}
    if not tail or tail[0]!='select' or forbidden.intersection(tail):return None
    for _,body in ctes[:2]:
        if not body or body[0]!='select' or forbidden.intersection(body):return None
    targets=[]
    for (name,body),target in zip(ctes[2:],('llm_invocation_runs','llm_usage_attempts')):
        if body[:2]!=('insert','into') or len(body)<5:return None
        schema=body[2].strip('"');relation=body[4].strip('"')
        if (schema,body[3],relation)!=('finnor_os','.',target):return None
        if forbidden.intersection(body[2:]):return None
        targets.append({'cte':name,'operation':'INSERT','relation':'finnor_os.'+target})
    return targets

def corrected_category(sql,original):
    target=insert_target(sql)
    if target in ('llm_calls','llm_usage_settlements','provider_budget_settlements'):return 'settlement'
    if target in ('llm_usage_attempts','llm_invocation_runs'):return 'admission'
    if admission_cte_targets(sql) is not None:return 'admission'
    return original

def validate_named_admission(row,category):
    if row.get('preparedName')=='llm-first-admission-v1' and (category!='admission' or admission_cte_targets(row['sql']) is None):
        raise ValueError('UNRECOGNIZED_NAMED_FIRST_ADMISSION_SQL')

def final_allocation(direct,categories,checkpoints):
    if checkpoints=={'dispatch'}:return 'admission'
    if checkpoints=={'accepted'}:return 'settlement'
    if direct=='transaction' and categories in ({'admission'},{'settlement'}):return next(iter(categories))
    return direct

def attribute_buffers(rows,usage):
    groups=collections.defaultdict(collections.Counter);details=[];phase_totals=collections.Counter()
    for row in rows:
        if row['role'] not in ('finnor_app','finnor_worker') or row.get('toplevel') is False:continue
        shape=normalize_sql(row.get('query') or '');observed=usage.get(shape,{})
        categories=sorted(observed.get('categories',set()))
        category=categories[0] if len(categories)==1 else 'mixed_same_sql_shape' if categories else 'unmatched'
        values={key:int(row[key]) for key in COUNTERS}
        groups[category].update(values);phase_totals.update(values)
        details.append({'queryid':row['queryid'],'role':row['role'],'normalizedShapeSha256':hashlib.sha256('\x1f'.join(shape).encode()).hexdigest(),'allocation':category,'observedCategories':categories,'matchingReceiptCountAcrossRoles':observed.get('count',0),'exampleReceiptIds':observed.get('examples',[]),'counters':values})
    recombined=collections.Counter()
    for values in groups.values():recombined.update(values)
    if recombined!=phase_totals:raise ValueError('BUFFER_COUNTER_CONSERVATION_FAILED')
    return {'phaseTotals':dict(phase_totals),'categories':{key:dict(value) for key,value in groups.items()},'rows':details,'counterConservation':True}

def run(source,destination):
    source=pathlib.Path(source).resolve();destination=pathlib.Path(destination).resolve()
    if destination.exists():raise ValueError('FRESH_OFFLINE_OUTPUT_DIRECTORY_REQUIRED')
    provenance=load(source/'provenance.json')
    frozen=HERE/'analyze-replay.py';frozen_sha=sha_file(frozen)
    source_manifest=load(source/'source-files.json') if (source/'source-files.json').exists() else {}
    expected=source_manifest.get('verification/budget-ledger/analyze-replay.py')
    if expected!=frozen_sha and not provenance['smoke']:raise ValueError('FROZEN_RECONCILER_SOURCE_MISMATCH')
    original_cpu=load(source/'cpu-reconciled.json');original_reconciliation=load(source/'independent-reconciliation.json')
    source_warning=load(source/'qualification-warning.json') if (source/'qualification-warning.json').exists() else None
    if original_reconciliation['status']!='PASS':raise ValueError('ORIGINAL_ACCOUNTING_RECONCILIATION_REQUIRED')
    destination.mkdir(parents=True)
    inputs=['database-exports.json','request-outcomes.json','model-provider-journal.json','provider-journal.json','provenance.json','source-validation.json','source-files.json']
    inputs += [f'{phase}-query-buffers.json' for phase in ('busy','small','capability')]
    inputs += ['postgres.log' if (source/'postgres.log').exists() else 'postgres.log.gz']
    for name in inputs:
        if (source/name).exists():shutil.copy2(source/name,destination/name)
    query_source=source/'queries.jsonl';opener=open
    if not query_source.exists():query_source=source/'queries.jsonl.gz';opener=gzip.open
    raw_hash=hashlib.sha256();derived_hash=hashlib.sha256();changes=[];metadata=[];shape_cache={};label_cache={}
    transactions=collections.defaultdict(lambda:{'raw':set(),'corrected':set(),'checkpoints':set()})
    with opener(query_source,'rb') as stream,(destination/'queries.jsonl').open('wb') as output:
        for line in stream:
            raw_hash.update(line);row=json.loads(line);old=row['category']
            key=row.get('sqlSha256') or hashlib.sha256(row['sql'].encode()).hexdigest()
            if key not in label_cache:label_cache[key]=corrected_category(row['sql'],None)
            new=label_cache[key] or old
            validate_named_admission(row,new)
            if old!=new:
                row['category']=new;replacement=(json.dumps(row,separators=(',',':'),ensure_ascii=False)+'\n').encode()
                check=json.loads(replacement);check['category']=old
                if check!=json.loads(line):raise ValueError('NON_CATEGORY_RECEIPT_CHANGE')
                changes.append({'id':row['id'],'phase':row['phase'],'transaction':row['transaction'],'sqlSha256':row.get('sqlSha256') or hashlib.sha256(row['sql'].encode()).hexdigest(),'insertTarget':insert_target(row['sql']),'dataModifyingCteTargets':admission_cte_targets(row['sql']),'rawCategory':old,'correctedCategory':new,'originalLineSha256':hashlib.sha256(line).hexdigest(),'derivedLineSha256':hashlib.sha256(replacement).hexdigest()})
            else:replacement=line
            derived_hash.update(replacement);output.write(replacement)
            phase=sys.intern(row['phase']);old=sys.intern(old);new=sys.intern(new);tx=row['transaction']
            if key not in shape_cache:shape_cache[key]=normalize_sql(row['sql'])
            metadata.append((row['id'],phase,tx,old,new,key))
            if tx is not None:
                entry=transactions[tx]
                if old!='transaction':entry['raw'].add(old)
                if new!='transaction':entry['corrected'].add(new)
                if row['checkpoint']:entry['checkpoints'].add(row['checkpoint'])
    if original_reconciliation['files']['queries.jsonl']!=raw_hash.hexdigest():raise ValueError('ORIGINAL_QUERY_RECEIPT_HASH_MISMATCH')
    usage=collections.defaultdict(lambda:collections.defaultdict(lambda:{'categories':set(),'count':0,'examples':[]}));allocations=[]
    for rid,phase,tx,old,new,key in metadata:
        entry=transactions.get(tx,{'raw':set(),'corrected':set(),'checkpoints':set()})
        before=final_allocation(old,entry['raw'],entry['checkpoints']);after=final_allocation(new,entry['corrected'],entry['checkpoints'])
        shape=usage[phase][shape_cache[key]];shape['categories'].add(after);shape['count']+=1
        if len(shape['examples'])<6:shape['examples'].append(rid)
        if before!=after:allocations.append({'id':rid,'phase':phase,'transaction':tx,'rawAllocatedCategory':before,'correctedAllocatedCategory':after,'reason':'STATEMENT_WRITE_TARGETS' if old!=new else 'COMPLETE_ACCOUNTING_TRANSACTION_CONTEXT'})
    del metadata
    spec=importlib.util.spec_from_file_location('frozen_reconciler',frozen);module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
    with contextlib.redirect_stdout(io.StringIO()):module.analyze(destination)
    corrected_cpu=load(destination/'cpu-reconciled.json');corrected_reconciliation=load(destination/'independent-reconciliation.json')
    corrections=[]
    for phase in sorted({r['phase'] for r in original_cpu['totals']}|{r['phase'] for r in corrected_cpu['totals']}):
        before={r['category']:r for r in original_cpu['totals'] if r['phase']==phase};after={r['category']:r for r in corrected_cpu['totals'] if r['phase']==phase}
        for metric in ('cpuMs','queries','samples'):
            a=sum(x[metric] for x in before.values());b=sum(x[metric] for x in after.values())
            if not math.isclose(a,b,rel_tol=1e-12,abs_tol=1e-7):raise ValueError(f'ALLOCATION_CONSERVATION_FAILED:{phase}:{metric}:{a}:{b}')
        corrections.append({'phase':phase,'originalTotals':before,'correctedTotals':after,'totalCpuConserved':True,'queryAndSampleCountsConserved':True})
    if original_reconciliation['counts']!=corrected_reconciliation['counts']:raise ValueError('ACCOUNTING_COUNTS_CHANGED')
    if sha_file(source/'debit-ledger.csv')!=sha_file(destination/'debit-ledger.csv'):raise ValueError('DEBIT_LEDGER_CHANGED')
    buffer_audit={phase:attribute_buffers(load(destination/f'{phase}-query-buffers.json'),usage[phase]) for phase in ('busy','small','capability') if (destination/f'{phase}-query-buffers.json').exists()}
    audit={'schema':'finnor.budget-offline-attribution.v3','revision':REVISION,'offlineAnalyzerSha256':sha_file(__file__),'frozenReconcilerSha256':frozen_sha,'sourceQualificationWarning':source_warning,'originalCpuSha256':sha_file(source/'cpu-reconciled.json'),'originalReconciliationSha256':sha_file(source/'independent-reconciliation.json'),'rawQueriesUncompressedSha256':raw_hash.hexdigest(),'derivedQueriesSha256':derived_hash.hexdigest(),'directCategoryChanges':changes,'allocationChanges':allocations,'phaseConservation':corrections,'ledgerUnchanged':True,'accountingCountsUnchanged':True,'qualification':'Offline accounting-label correction only; original raw data, frozen executed harness and original derived outputs remain unchanged. Explicit data-modifying first-admission CTEs and their full transaction context count as admission. Unknown named first-admission SQL is rejected. Buffer attribution retains mixed and unmatched SQL shapes.'}
    (destination/'classification-correction.json').write_text(json.dumps(audit,indent=2)+'\n')
    (destination/'buffer-attribution-audit.json').write_text(json.dumps({'revision':REVISION,'method':'Match comment-free SQL lexical shapes after replacing parameter numbering and scalar literals. Preserve identifiers, operators and token order. Assign only shapes observed in one final accounting category; retain mixed/unmatched groups. No per-role receipt-count equality is claimed.','phases':buffer_audit},indent=2)+'\n')
    corrected_cpu['measurementRevision']=REVISION
    corrected_cpu['bufferReads']={'method':'Conservative lexical SQL-shape attribution; mixed and unmatched groups retained. Detailed row audit is in buffer-attribution-audit.json.','phases':{phase:{key:value for key,value in result.items() if key!='rows'} for phase,result in buffer_audit.items()}}
    corrected_cpu['classificationCorrection']={'directChanges':len(changes),'allocationChanges':len(allocations),'audit':'classification-correction.json','cpuAndQueryCountsConserved':True}
    (destination/'cpu-reconciled.json').write_text(json.dumps(corrected_cpu,indent=2)+'\n')
    corrected_reconciliation['measurementRevision']=REVISION
    corrected_reconciliation['sourceQualificationWarning']=source_warning
    corrected_reconciliation['offlineCorrection']={'auditSha256':sha_file(destination/'classification-correction.json'),'bufferAuditSha256':sha_file(destination/'buffer-attribution-audit.json'),'originalRawQueriesSha256':raw_hash.hexdigest(),'derivedQueriesSha256':derived_hash.hexdigest(),'originalOutputsPreserved':True,'accountingCountsAndLedgerUnchanged':True}
    corrected_reconciliation['files']['cpu-reconciled.json']=sha_file(destination/'cpu-reconciled.json')
    (destination/'independent-reconciliation.json').write_text(json.dumps(corrected_reconciliation,indent=2)+'\n')
    return {'status':corrected_reconciliation['status'],'revision':REVISION,'sourceQualificationWarning':source_warning,'directCategoryChanges':len(changes),'allocationChanges':len(allocations),'admissionCpuMsPerCorrectAuthorizedDispatch':corrected_reconciliation['admissionCpuMsPerCorrectAuthorizedDispatch'],'ledgerUnchanged':True,'phaseCpuConserved':True,'bufferCoverage':{phase:collections.Counter(row['allocation'] for row in values['rows']) for phase,values in buffer_audit.items()}}

if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('source');parser.add_argument('destination');args=parser.parse_args()
    print(json.dumps(run(args.source,args.destination),indent=2))
