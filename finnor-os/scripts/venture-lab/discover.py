"""Mine a market hypothesis from two independent constraints and a third issuer's asset."""
import argparse, hashlib, re
from pathlib import Path
import numpy as np
from sklearn.feature_extraction.text import TfidfVectorizer
from corpus import read,write,sha,FILES

# Require an identifiable operating mechanism in business-section records.
# Merely mentioning the subject (for example, being bound by a law)
# does not suffice. This is a high-recall signal for later qualification.
VERB=re.compile(r"\b(?:we (?:also |currently |directly |now |primarily |have )?(?:provid\w*|offer\w*|operat\w*|distribut\w*|own\w*|sell\w*|suppl\w*|manag\w*|enable\w*|deliver\w*|produc\w*|build\w*|launch\w*|develop\w*|manufactur\w*|maintain\w*)|provides|serves|offers|allows|enables|includes|connects|delivers|manufactures|operates|develops|customers can|used by|used to)\b",re.I)
WEAK=re.compile(r"\b(ability to|predict|future success|expenditures|legislators?|regulators?|agreements?|contingenc\w*|dependent|tax|liabilit\w*|generally|rely|relies|commit\w*|wages|pension\w*|contributions?|provisions?|discussed|bargaining|benefits|practices|lease obligations|human resources|chief|dividends?|stakeholders?|leadership|diversity|revenue recognition)\b",re.I)
def mine(rows,x,limit=24):
    need=np.array([i for i,r in enumerate(rows) if r['role']=='constraint'],int)
    asset=np.array([i for i,r in enumerate(rows) if r['role']=='asset' and VERB.search(r['text']) and not WEAK.search(r['text'])],int)
    if len(need)<2 or not len(asset):return []
    issuers=np.array([r['issuer'] for r in rows])
    # Downweight terms like 'risk' that are common across the population.
    tf=TfidfVectorizer(stop_words='english',max_df=.24,ngram_range=(1,2),min_df=2,sublinear_tf=True)
    try: features=tf.fit_transform([r['text'] for r in rows])
    except ValueError:return []
    terms=tf.get_feature_names_out()
    # Calibrate for each sentence's tendency to match every other sentence.
    def score(a,b):
        sim=x[a]@x[b].T
        bg=(sim.mean(axis=0)[None,:]+sim.mean(axis=1)[:,None])*.5
        literal=(features[a]@features[b].T).toarray()
        return .8*(sim-bg*.6)+.2*literal,sim
    pairs,raw=score(need,need)
    transfer,unadjusted=score(need,asset)
    pairs[issuers[need][:,None]==issuers[need][None,:]]=-1
    pairs[(raw>.96)|(raw<.42)]=-1
    candidates=[]
    for i,u in enumerate(need):
        for j in np.argsort(-pairs[i],kind='stable')[:4]:
            v=need[j]
            if pairs[i,j]<=0:continue
            rank=(transfer[i]+transfer[j])*.25+.5*np.minimum(transfer[i],transfer[j])
            rank[(issuers[asset]==issuers[u])|(issuers[asset]==issuers[v])]=-1
            k=rank.argmax()
            if rank[k]<=0 or min(unadjusted[i,k],unadjusted[j,k])<.28:continue
            # Require some bridge beyond the fact that two companies are alike.
            w=asset[k]
            nz=features[u].multiply(features[v]).tocsr()
            common=[terms[n] for n in nz.indices[np.argsort(-nz.data)][:6]]
            if not common:continue
            # Productive transfer matters more than identical boilerplate.
            merit=.23*pairs[i,j]+.77*rank[k]
            candidates.append((float(merit),int(u),int(v),int(w),common))
    picked=[];taken=set(); loads={}
    for merit,u,v,w,common in sorted(candidates,key=lambda a:(-a[0],a[1:4])):
        if len(picked)>=limit:break
        if taken.intersection((u,v,w)) or any(loads.get(issuers[n],0)>=3 for n in (u,v,w)):continue
        center=(x[u]+x[v])/np.linalg.norm(x[u]+x[v])
        if any(center@c>.61 for _,c in picked): continue
        # The incumbent check is an alternative to investigate, never a novelty certificate.
        alt=(x[asset]@center)
        alt[issuers[asset]==issuers[w]]=-1
        challenger=asset[alt.argmax()] if alt.max()>.25 else None
        indexes=[u,v,w]+([] if challenger is None else [int(challenger)])
        identity='-'.join(sorted(rows[l]['id'] for l in (u,v))+[rows[w]['id']])
        item={'id':sha(identity.encode())[:10], 'rank':len(picked)+1, 'terms':common,
              'score':round(merit,5),'evidence':[rows[n] for n in indexes]}
        picked.append((item,center))
        taken.update((u,v,w))
        for n in (u,v,w): loads[issuers[n]]=loads.get(issuers[n],0)+1
    return [item for item,_ in picked]

def inputs(root):
    rows=read(root/'records.json')
    x=np.load(root/'vectors.npy',allow_pickle=False)
    if x.shape!=(len(rows),384) or not np.isfinite(x).all() or len(rows)>6500 or len({r['id'] for r in rows})!=len(rows):
        raise ValueError('Invalid or over-budget corpus')
    return rows,x

def main():
    p=argparse.ArgumentParser()
    p.add_argument('source',type=Path)
    p.add_argument('output',type=Path)
    p.add_argument('--cutoff',default='2024-12-31')
    a=p.parse_args()
    if a.output.exists():raise FileExistsError(a.output)
    rows,x=inputs(a.source)
    if any(r['date']>a.cutoff for r in rows):raise ValueError('Later records entered the discovery partition')
    cards=mine(rows,x)
    report=dict(cutoff=a.cutoff,records=len(rows),issuers=len({r['issuer'] for r in rows}),models=FILES,
                hashes={f:sha((a.source/f).read_bytes()) for f in ('vectors.npy','records.json')},
                implementation=sha(Path(__file__).read_bytes()),candidates=cards)
    write(a.output,report)
    print(len(cards),'leads',sha(a.output.read_bytes()))
if __name__=='__main__':main()
