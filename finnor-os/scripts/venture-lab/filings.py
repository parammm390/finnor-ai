"""Download public annual filings without supplying topics or product names."""
from concurrent.futures import ThreadPoolExecutor
import argparse, hashlib, json, pathlib, re, threading, time
import requests

lock, last = threading.Lock(), 0.
def get(url, path, agent):
    global last
    if path.exists():
        return path.read_bytes()
    for attempt in range(3):
        with lock:
            time.sleep(max(0., last + .38 - time.monotonic()))
            last = time.monotonic()
        try:
            r = requests.get(url, timeout=(10, 42), headers={'User-Agent': agent}, allow_redirects=False)
            if r.status_code != 200:
                raise ValueError(str(r.status_code))
            raw = r.content
            if path.suffix == '.json':
                json.loads(raw)
            elif len(raw) < 50_000 or b'<html' not in raw[:2000].lower():
                raise ValueError("Unexpected filing")
            path.write_bytes(raw)
            return raw
        except (ValueError, requests.RequestException):
            if attempt == 2 or getattr(locals().get('r'), 'status_code', 0) in {403,404}:
                raise
            time.sleep(2 ** (attempt + 1))

def main():
    p = argparse.ArgumentParser()
    p.add_argument('directory', type=pathlib.Path)
    p.add_argument('--issuers', type=pathlib.Path, default=pathlib.Path(__file__).with_name('companies.txt'))
    p.add_argument('--agent', required=True, help='Identify your organization and contact per EDGAR fair access')
    p.add_argument('--years', nargs='+', type=int, default=[2024,2025])
    args = p.parse_args()
    root=args.directory
    root.mkdir(exist_ok=True, parents=True)
    catalogue=json.loads(get("https://www.sec.gov/files/company_tickers.json",root/'tickers.json',args.agent))
    lookup={v['ticker']:int(v['cik_str']) for v in catalogue.values()}
    symbols=list(dict.fromkeys(args.issuers.read_text().split()))
    if len(symbols)>150 or any(not re.fullmatch(r'[A-Z0-9.-]{1,12}',s) for s in symbols):
        raise ValueError('Expected up to 150 ticker symbols')
    def pull(sym):
        records=[]
        try:
            cik=lookup[sym]
            index=json.loads(get(f"https://data.sec.gov/submissions/CIK{cik:010}.json",root/f"{sym}.json",args.agent))
            filings=index['filings']['recent']
        except Exception as err:
            return [{'ticker':sym,'error':str(err)}]
        for year in args.years:
            try:
                i=min((i for i,f in enumerate(filings['form']) if f=='10-K' and filings['filingDate'][i][:4]==str(year)),
                      key=lambda i:filings['filingDate'][i], default=None)
                if i is None:
                    raise ValueError('No 10-K in recent filings for this year')
                accession=filings['accessionNumber'][i].replace('-','')
                file=filings['primaryDocument'][i]
                if not accession.isdecimal() or not re.fullmatch(r'[a-zA-Z0-9._-]+\.html?',file):
                    raise ValueError('Unexpected filing path')
                url=f"https://www.sec.gov/Archives/edgar/data/{cik}/{accession}/{file}"
                name=f"{sym}-{year}.htm"
                raw=get(url,root/name,args.agent)
                records.append(dict(ticker=sym,cik=cik,company=index['name'],date=filings['filingDate'][i],
                                    url=url,file=name,sha256=hashlib.sha256(raw).hexdigest()))
            except Exception as err:
                records.append(dict(ticker=sym,year=year,error=str(err)))
        print(sym, [(r.get('date'), r.get('error')) for r in records],flush=True)
        return records
    with ThreadPoolExecutor(max_workers=4) as pool:
        rows=sum(pool.map(pull,symbols),[])
    (root/'manifest.json').write_text(json.dumps(rows,indent=2)+'\n')
    print(len(symbols),'tickers',sum('url' in r for r in rows),'filings',sum('error' in r for r in rows),'missing')
if __name__=='__main__': main()
