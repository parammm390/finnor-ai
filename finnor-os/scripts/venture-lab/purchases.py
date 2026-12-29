"""Build the offline input, omitting descriptions and supplier information."""
from pathlib import Path
import sys
from markets import load,encode

def sample(folder):
    early=load(folder,True)
    return dict(early=early,later=load(folder,False,[r['ocid'] for r in early]))
if __name__=='__main__':
    with Path(sys.argv[2]).open('xb') as f:f.write(encode(sample(Path(sys.argv[1]))))
