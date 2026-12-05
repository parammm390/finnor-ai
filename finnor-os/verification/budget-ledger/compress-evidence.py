#!/usr/bin/env python3
"""Compress completed raw evidence only after a verified SHA-256 round trip."""
import argparse,gzip,hashlib,json,os,pathlib

def compress(path):
    path=pathlib.Path(path);before=path.stat();target=path.with_name(path.name+'.gz');temporary=path.with_name(path.name+'.gz.incomplete')
    if target.exists() or temporary.exists():raise RuntimeError('EXISTING_COMPRESSED_EVIDENCE_REFUSED')
    source_hash=hashlib.sha256();size=0
    with open(path,'rb') as source,open(temporary,'xb') as raw,gzip.GzipFile(filename='',mode='wb',fileobj=raw,mtime=0,compresslevel=6) as compressed:
        for block in iter(lambda:source.read(1024*1024),b''):source_hash.update(block);size+=len(block);compressed.write(block)
    check=hashlib.sha256();check_size=0
    with gzip.open(temporary,'rb') as source:
        for block in iter(lambda:source.read(1024*1024),b''):check.update(block);check_size+=len(block)
    after=path.stat()
    if (before.st_ino,before.st_size,before.st_mtime_ns)!=(after.st_ino,after.st_size,after.st_mtime_ns) or source_hash.digest()!=check.digest() or size!=check_size:raise RuntimeError('COMPRESSION_ROUND_TRIP_FAILED')
    os.replace(temporary,target)
    compressed_hash=hashlib.sha256(target.read_bytes()).hexdigest()
    receipt={'original':path.name,'compressed':target.name,'uncompressedBytes':size,'compressedBytes':target.stat().st_size,'uncompressedSha256':source_hash.hexdigest(),'compressedSha256':compressed_hash,'roundTripVerified':True}
    path.with_name(path.name+'.compression.json').write_text(json.dumps(receipt,indent=2)+'\n')
    path.unlink();return receipt

if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('files',nargs='+');a=p.parse_args()
    for file in a.files:print(json.dumps(compress(file)))
