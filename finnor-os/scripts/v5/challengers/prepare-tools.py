#!/usr/bin/env python3
"""Optional, explicit download step. No system installs, public endpoints only. Linux x86-64 with Debian 13 libraries."""
from pathlib import Path
from hashlib import sha256
from io import BytesIO
from urllib.request import urlopen
import os,sys,subprocess,tarfile,zipfile,shutil
H=Path(__file__).resolve().parent;D=H/'.tools';D.mkdir(exist_ok=True)
assets=[
('spicedb','https://github.com/authzed/spicedb/releases/download/v1.57.1/spicedb_1.57.1_linux_amd64.tar.gz','2dcce08149b432448fe4d0093e630c360134c289ac824a34b3023acbe28f4c61'),
('temporal','https://github.com/temporalio/cli/releases/download/v1.10.2/temporal_cli_1.10.2_linux_amd64.tar.gz','83393382bc386e64e6b18fd62e2f145662e38a130b075c9c71c4ff65eacf7894'),
('scip.deb','https://www.scipopt.org/download/release/scipoptsuite_10.1.0-1+trixie_amd64.deb','cf5dd0b675e268fa3a2e802a36df0df7079fdfdc4606a44ffde136899570c56a')]
for name,url,digest in assets:
 data=urlopen(url,timeout=90).read(150*1024*1024); assert sha256(data).hexdigest()==digest,'binary archive SHA mismatch'
 if name.endswith('.deb'):
  p=D/name;p.write_bytes(data);subprocess.run(['dpkg-deb','-x',str(p),str(D/'scip10')],check=True)
 else:
  with tarfile.open(fileobj=BytesIO(data),mode='r:gz') as a:
   entry,=[x for x in a.getmembers() if Path(x.name).name==name and x.isreg()];(D/name).write_bytes(a.extractfile(entry).read());(D/name).chmod(0o700)
subprocess.run([sys.executable,'-m','pip','install','--disable-pip-version-check','--only-binary=:all:','--target',str(D/'sdks'),'-r',str(H/'requirements-sdk.txt')],check=True)
subprocess.run([sys.executable,'-m','pip','install','--only-binary=:all:','--no-deps','--target',str(D/'pyscipopt'),'pyscipopt==6.3.0'],check=True)
(D/'d2').mkdir(exist_ok=True);shutil.copy(H/'d2-package.json',D/'d2/package.json');shutil.copy(H/'d2-package-lock.json',D/'d2/package-lock.json')
subprocess.run(['npm','ci','--prefix',str(D/'d2'),'--ignore-scripts','--no-audit','--no-fund'],check=True)
