"""Produce dated evidence from raw public documents. No inference from issuer names."""
from pathlib import Path
import argparse, hashlib, json, re
from lxml import html
import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

FILES={'mini.onnx':'afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1',
       'tokenizer.json':'da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0'}
def sha(b):return hashlib.sha256(b).hexdigest()
def read(path):return json.loads(Path(path).read_text())
def write(path,obj):Path(path).write_text(json.dumps(obj,ensure_ascii=False,indent=2)+'\n')

class Encoder:
    def __init__(self,folder):
        for f,h in FILES.items():
            if sha((Path(folder)/f).read_bytes())!=h: raise ValueError('Unexpected model file '+f)
        self.tok=Tokenizer.from_file(str(Path(folder)/'tokenizer.json'))
        self.tok.enable_truncation(max_length=112)
        self.tok.enable_padding()
        opts=ort.SessionOptions()
        opts.inter_op_num_threads=1
        opts.intra_op_num_threads=3
        self.net=ort.InferenceSession(str(Path(folder)/'mini.onnx'),opts,providers=['CPUExecutionProvider'])
    def __call__(self,texts):
        ids=sorted(range(len(texts)),key=lambda i:len(texts[i]))
        result=np.zeros((len(ids),384),dtype=np.float32)
        for i in range(0,len(ids),32):
            idx=ids[i:i+32]
            tokens=self.tok.encode_batch([texts[j] for j in idx])
            values=np.array([t.ids for t in tokens],dtype=np.int64)
            mask=np.array([t.attention_mask for t in tokens],dtype=np.int64)
            y=self.net.run(None,{'input_ids':values,'attention_mask':mask,'token_type_ids':0*mask})[0]
            pool=(y*mask[:,:,None]).sum(axis=1)
            result[idx]=pool/np.maximum(np.linalg.norm(pool,axis=1,keepdims=True),1e-8)
        return result

# Sections identify rhetorical roles. These filters describe evidence quality,
# never a specific product, sector, company, transaction or expected answer.
NEED=re.compile(r'\b(shortages?|insufficient|volatile|costly|expensive|delays?|disrupt\w*|waste|interrupt\w*|adverse|increased? costs?|fail\w*|inefficien\w*|challenges?|limited|restrict\w*|uncertain\w*|difficult\w*|unable|harm|prevent\w*|unavailable|lack|reliance|rely|damage|dependent?|dependence|loss|unpredict\w*|risk|complex\w*|excess|pressure|expos\w*|inadequate|cannot|significant costs?)\b',re.I)
ASSET=re.compile(r'\b(operat\w+|own[s]?|manage[s]?|manufactur\w*|provid\w*|serve[s]?|enables?|built|designed|develop\w*|produces?|facilities|facility|network|fleet|us[e][sd]?|offers?|distribute\w*|capabilit\w*|sell[s]?|located|processes|support[s]?|connects?|equipment|produce|deliver[s]?|allow[s]?|technology)\b',re.I)
NOISE=re.compile(r'\b(class [a-c]|securities act|exchange act|dilut\w*|accounting|consolidated financial|impairment|accounting standards|deferred tax|part [ivx]+|form 10|common stock|executive officer|forward-looking|statements? of|earnings per|shareholder|indebtedness|interest rates?|foreign exchange|credit ratin\w*|fiscal year ended|tax laws?|litigation|trading price|disclosure controls|incorporated by reference|material weakness|annual report|common shares|results of operations|operating results|financial condition|cybersecurity|malware|unauthorized access)\b',re.I)
FORMULA=re.compile(r"\b(director[s]?|board members?|shareholder\w*|stockholder\w*|covenant\w*|periodic reports?|SEC|trading|corporate governance|executives?|laws and regulations|risk factors?|inherent uncertainties|rating agencies|10-k|capital stock|net income|issuance|material adverse effect|reporting requirements?|stock price|debt financing|tax rate|corporate tax|currency|equity securities|debt securities|liability insurance|compensation committee|esg|financial performance|sensitive information|data breach\w*|security breach\w*|misappropriat\w*|intellectual property|source code|infring\w*)\b",re.I)
NEGATIVE=re.compile(r"\b(fail\w*|may|could|would|challenge\w*|uncertain\w*|risk\w*|difficult\w*|restrict\w*|laws?|regulation\w*|compliance|unable|expect\w*|plan[s]? to|intend\w*|potential|requires?|competition|competitors?|believe|purpose|subject to|committees?|insurance|employ\w*|human capital|incentive\w*|training|workplace|directors?|salary|compensation|patents?|litigat\w*|copyright\w*)\b",re.I)
ACTIVE=re.compile(r"\b(provides?|serves?|owns?|delivers?|includes?|helps?|sells?|allows?|enables?|suppl(?:y|ies)|connects?|support[s]?|manages?|operates?|develops?|produces?|offers?|manufactures?|distribute[s]?|our (?:facilities|products|technology|network|fleet|operations|platform|solutions)|customers? can|used (?:to|by))\b",re.I)
MARKER=re.compile(r'^item\s*(1a|1b|1c|1|2|7|8)\b',re.I)
def paragraphs(raw):
    tree=html.fromstring(raw,parser=html.HTMLParser(encoding='utf-8',no_network=True,recover=True))
    for block in tree.xpath("//*[local-name()='script' or local-name()='style' or @hidden or contains(translate(@style,' ',''),'display:none')]"):
        block.drop_tree()
    nodes=tree.xpath('//p[not(ancestor::table)]|//div[not(descendant::div or descendant::p or ancestor::table or ancestor::p)]')
    lines=[' '.join(''.join(el.itertext()).replace('\xad','').split()) for el in nodes]
    return [s for s in lines if s]
def sections(lines):
    marks=[(i,m.group(1).lower()) for i,s in enumerate(lines) if len(s)<130 and (m:=MARKER.match(s))]
    # A table of contents does not qualify as a substantive section.
    pairs=[]
    for i,m in marks:
        if m!='1a':continue
        before=[p for p,t in marks if t=='1' and p<i]
        after=[p for p,t in marks if t in ('1b','1c','2') and p>i]
        if before and after:
            a,b=max(before),min(after)
            if i-a>5 and b-i>5:pairs.append((b-a,a,i,b))
    if not pairs:return {}
    _,a,i,b=max(pairs)
    return {'asset':lines[a+1:i],'constraint':lines[i+1:b]}
def select(lines, role, limit):
    cue=NEED if role=='constraint' else ASSET
    phrases=[]
    for line in lines:
        for raw in re.split(r'(?<=[.!?])\s+(?=[A-Z0-9])',line):
            text=raw.strip(' •▪–●')
            if not 84<=len(text)<=410 or NOISE.search(text) or FORMULA.search(text) or not cue.search(text): continue
            if role=="asset" and (NEGATIVE.search(text) or not ACTIVE.search(text)):continue
            if text[-1:] not in '.!?': continue
            if not re.match('[A-Z0-9]', text) or text.endswith((' U.S.',' U.K.',' Inc.',' e.g.')): continue
            if len(re.findall('[a-z]+',text))<11:continue
            weight=min(3,len(set(s.lower() for s in cue.findall(text)))) + .6*bool(re.search('[0-9]',text))
            weight+=min(len(text),215)/240
            phrases.append((weight,text))
    ret=[]; seen=[]
    for _,s in sorted(phrases,key=lambda t:-t[0]):
        tokens=set(re.findall('[a-z]{4,}',s.lower()))
        if not tokens or any(len(tokens & old)/len(tokens|old)>.62 for old in seen):continue
        ret.append(s);seen.append(tokens)
        if len(ret)==limit:break
    return ret
def documents(root,year):
    rows=[]; coverage=[]
    for r in read(root/'manifest.json'):
        if not r.get('date','').startswith(str(year)+'-'): continue
        raw=(root/r['file']).read_bytes()
        if sha(raw)!=r['sha256']:raise ValueError('Filing changed '+r['file'])
        blocks=sections(paragraphs(raw))
        counts={}
        for role in ('asset','constraint'):
            s=select(blocks.get(role,[]),role,48)
            counts[role]=len(s)
            for text in s:
                key=sha((r['url']+'\n'+role+'\n'+text).encode())[:14]
                rows.append(dict(id=key,issuer=str(r['cik']),ticker=r['ticker'],date=r['date'],role=role,text=text,url=r['url']))
        coverage.append(dict(ticker=r['ticker'],**counts))
    return rows,coverage

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('source',type=Path)
    parser.add_argument('model',type=Path)
    parser.add_argument('output',type=Path)
    parser.add_argument('year',type=int)
    p=parser.parse_args()
    p.output.mkdir(exist_ok=False,parents=True)
    rows,coverage=documents(p.source,p.year)
    write(p.output/'coverage.json',coverage)
    write(p.output/'records.json',rows)
    print(len(rows),'sentences from',len(set(r['issuer'] for r in rows)),'issuers. Missing sections:',
          [r['ticker'] for r in coverage if not r['asset'] or not r['constraint']],flush=True)
    X=Encoder(p.model)([r['text'] for r in rows])
    np.save(p.output/'vectors.npy',X)
    print('Ready',X.shape,flush=True)
if __name__=='__main__':main()
