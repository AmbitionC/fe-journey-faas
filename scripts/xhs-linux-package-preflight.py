"""Branch-only packaging and read-only archive comparison. Never deploys or uploads."""
import argparse, collections, hashlib, json, os, re, stat, subprocess, sys, zipfile, traceback, io, posixpath
from pathlib import Path, PurePosixPath

ROOTS = {'server.js','main.js','package.json','package-lock.json','dist','node_modules','noderuntime','assets','project-source'}
REQUIRED = {'server.js','main.js','package.json','package-lock.json','dist/service/xhsDrafts/codec.js','dist/service/xhsDrafts/assets.js','dist/service/xhsDrafts/index.js','dist/function/xhsDrafts.js','noderuntime/bin/node','assets/civil/guokao-2027.json.gz','assets/civil/guokao-scores.json.gz','project-source/agent-sandbox.zip','project-source/eval-evolve.zip','project-source/general-agent.zip'}
REQUIRED.update('dist/service/xhsDrafts/'+n+'.js' for n in ('edition','index','model','store'))
REQUIRED.update({'dist/service/resume/http.js','dist/service/resume/shared.js','dist/common/mainCompatDefaults.js','dist/service/resume/store.js','dist/service/resume/vault.js','dist/service/resume/client.js'})
MASK=(1<<64)-1
OLD_BYTES=114831242
OLD_SHA='a7bd4c4584ada84910a585f8f3a8f4b64b6c0d5585d2ab9bb99577968603649b'
OLD_CRC='4032458804171525261'
VENDOR_TEST_CERTS={'node_modules/@midwayjs/mock/ssl/ssl.key','node_modules/@midwayjs/mock/ssl/ssl.pem'}
OFFICIAL_EMPTY_NPMRC='noderuntime/lib/node_modules/npm/.npmrc'
# These are the public dev-only mock 3.19.2 fixture and tracked public env-example
# fingerprints, not runtime credentials. Old exact rollback may contain these bytes.
PUBLIC_FIXTURES={
    'node_modules/@midwayjs/mock/ssl/ssl.key':'01c3ecebe49ff9c0bab17659878bd408061774203181cc4faefeb60f6731e939',
    'node_modules/@midwayjs/mock/ssl/ssl.pem':'e13c4f72c0be2be073df4641e01f24790b74a2e6c68e8da2e9a13318f8e7aa7e',
    '.env.example':'cabd121ab218e327cd2416cae9453cc63280f8dbbc66f38a229bb03536646104',
}
CREDENTIAL_PATTERNS={
    'pem':re.compile(rb'-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----\s+[A-Za-z0-9+/=]{30,}'),
    'github_token':re.compile(rb'(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{70,})(?![A-Za-z0-9_])'),
    'cloud_access_id':re.compile(rb'(?<![A-Za-z0-9])(?:AKIA[A-Z0-9]{16}|LTAI[A-Za-z0-9]{12,24})(?![A-Za-z0-9])'),
    'api_token':re.compile(rb'(?<![A-Za-z0-9_-])(?:sk-proj-[A-Za-z0-9_-]{35,}|sk-ant-[A-Za-z0-9_-]{35,}|sk-[A-Za-z0-9]{32,})(?![A-Za-z0-9_-])'),
}
MAX_ARCHIVE=500_000_000
MAX_UNCOMPRESSED=1_600_000_000
PEM=re.compile(rb'-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----\s+[A-Za-z0-9+/=]{30,}')
def need(ok):
    if not ok: raise ValueError('package preflight gate')
def digest(buf): return hashlib.sha256(buf).hexdigest()
def sha_file(path):
    sha=hashlib.sha256()
    with open(path,'rb') as f:
        for ch in iter(lambda:f.read(1024*1024),b''):sha.update(ch)
    return sha.hexdigest()
def crc_tables():
    normal, reflected=[],[]
    for b in range(256):
        a,c=b<<56,b
        for _ in range(8):
            a=((a<<1)^(0x42F0E1EBA9EA3693 if a>>63 else 0))&MASK
            c=(c>>1)^(0xC96C5795D7870F42 if c&1 else 0)
        normal.append(a);reflected.append(c)
    return normal,reflected
NORMAL,REFLECTED=crc_tables()
def checksum(path):
    a,b=0,MASK
    with open(path,'rb') as f:
        for part in iter(lambda:f.read(1024*1024),b''):
            for t in part:
                a=NORMAL[(a>>56)^t]^((a<<8)&MASK)
                b=REFLECTED[(b^t)&255]^(b>>8)
    return {'ECMA-182':str(a),'CRC-64/XZ':str(b^MASK)}
def safe_name(name):
    need(isinstance(name,str) and '\\' not in name and not name.startswith('/') and '\x00' not in name)
    p=PurePosixPath(name)
    need(p.parts and all(x not in ('..','.') for x in p.parts) and all(ord(c)>=32 for c in name))
    return str(p)
def secret_path(name):
    for c in PurePosixPath(name).parts:
        v=c.lower()
        if v in ('.git','.ssh','.codex','.agents','.aws','.aliyun','.env','credentials','credentials.json','id_rsa','id_ed25519','.npmrc') or v.startswith('.env.') or v.endswith(('.pem','.key','.p12','.pfx')):
            return True
    return False
def sensitive_categories(name):
    out=set()
    for c in PurePosixPath(name).parts:
        v=c.lower()
        if v=='.git':out.add('git_metadata')
        elif v in ('.ssh','.aws','.aliyun'):out.add('credential_directory')
        elif v in ('.codex','.agents'):out.add('agent_metadata')
        elif v=='.env' or v.startswith('.env.'):out.add('env_file')
        elif v=='.npmrc':out.add('npm_config')
        elif v in ('credentials','credentials.json','id_rsa','id_ed25519') or v.endswith(('.pem','.key','.p12','.pfx')):out.add('key_or_credential_file')
    return out
def nested_zip(path):
    with zipfile.ZipFile(path) as z:
        need(len(z.infolist())<=10000)
        size=0; seen=set()
        for i in z.infolist():
            n=safe_name(i.filename)
            need(n not in seen and not secret_path(n) and not stat.S_ISLNK(i.external_attr>>16))
            seen.add(n);size+=i.file_size;need(size<=200_000_000)
            if not i.is_dir():
                with z.open(i) as f:
                    prev=b''
                    for data in iter(lambda:f.read(1024*1024),b''):
                        need(not PEM.search(prev+data));prev=data[-512:]
        return len(seen),size
def paths(root):
    total=0; out=[]; nested=[]; excluded=[]
    package=json.loads((root/'package.json').read_text()) if (root/'package.json').read_bytes().startswith(b'{') else {}
    lock=json.loads((root/'package-lock.json').read_text()) if (root/'package-lock.json').read_bytes().startswith(b'{') else {}
    mock_dev=('@midwayjs/mock' in package.get('devDependencies',{}) and '@midwayjs/mock' not in package.get('dependencies',{}) and lock.get('packages',{}).get('node_modules/@midwayjs/mock',{}).get('dev') is True)
    for top in sorted(ROOTS):
        p=root/top;need(p.exists() and not p.is_symlink())
        candidates=[p] if p.is_file() else sorted(p.rglob('*'))
        for q in candidates:
            name=safe_name(q.relative_to(root).as_posix())
            if q.is_dir() and not q.is_symlink():continue
            # No developer credentials/config or private keys may enter artifact. The
            # clean npm tree may contain vendor test certificates: stop, don't silently prune.
            if name==OFFICIAL_EMPTY_NPMRC:
                need(not q.is_symlink() and q.is_file() and q.stat().st_size==0);excluded.append(name);continue
            if name in VENDOR_TEST_CERTS:
                need(mock_dev and not q.is_symlink() and q.is_file());excluded.append(name);continue
            need(not secret_path(name))
            mode=q.lstat().st_mode
            if stat.S_ISLNK(mode):
                target=os.readlink(q)
                need(not os.path.isabs(target) and q.resolve().is_relative_to(root) and q.resolve().exists())
                need(q.resolve().relative_to(root).parts[0] in ROOTS)
                total+=len(target.encode());out.append((q,name,mode,target));continue
            need(stat.S_ISREG(mode));total+=q.stat().st_size;need(total<=MAX_UNCOMPRESSED)
            if name.startswith('project-source/') and q.suffix=='.zip':nested.append(nested_zip(q))
            with q.open('rb') as f:
                prev=b''
                for block in iter(lambda:f.read(1024*1024),b''):
                    need(not PEM.search(prev+block));prev=block[-512:]
            out.append((q,name,mode,None))
    names={v[1] for v in out}
    need(REQUIRED<=names)
    need('dist/service/resume/privateConfig.js' not in names)
    need((root/'noderuntime/bin/node').stat().st_mode&0o111)
    need(len(out)<=250000)
    return sorted(out,key=lambda t:t[1]),total,nested,excluded
def make(root,out):
    root=root.resolve()
    need(not out.exists() and not out.resolve().is_relative_to(root))
    entries,total,nested,excluded=paths(root)
    fd=os.open(out,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
    with os.fdopen(fd,'wb') as fh, zipfile.ZipFile(fh,'w',compression=zipfile.ZIP_DEFLATED,compresslevel=6,allowZip64=True) as zip:
        for p,n,m,t in entries:
            info=zipfile.ZipInfo(n,(1980,1,1,0,0,0));info.create_system=3;info.external_attr=((stat.S_IFLNK|0o777) if t is not None else (stat.S_IFREG|(0o755 if m&0o111 else 0o644)))<<16
            info.compress_type=zipfile.ZIP_DEFLATED; info._compresslevel=6
            with zip.open(info,'w',force_zip64=False) as z:
                if t is not None:z.write(t.encode())
                else:
                    with p.open('rb') as f:
                        for ch in iter(lambda:f.read(1024*1024),b''):z.write(ch)
    need(0<out.stat().st_size<=MAX_ARCHIVE)
    return {'mode':'package-only','candidateBytes':out.stat().st_size,'candidateSha256':sha_file(out),'candidateCRC64':checksum(out),'fileCount':len(entries),'uncompressedBytes':total,'nestedZipEntryCounts':[i[0] for i in nested],'allowlist':sorted(ROOTS),'excludedKnownDevMockTestCertificateCount':len(set(excluded)&VENDOR_TEST_CERTS),'excludedEmptyOfficialNpmrc':OFFICIAL_EMPTY_NPMRC in excluded,'requiredPathsPresent':True,'noSecretInjected':True,'uploaded':False}
def root_label(n):
    top=n.split('/')[0]
    return top if top in ROOTS else 'other'
def token_hits(chunks):
    sha=hashlib.sha256(); found=set(); prev=b''
    for data in chunks:
        sha.update(data)
        block=prev+data
        found.update(k for k,p in CREDENTIAL_PATTERNS.items() if p.search(block))
        prev=block[-512:]
    return sha.hexdigest(),found
def archive_safety_index(path):
    found={}; total=0; counts=collections.Counter(); unknown=collections.Counter(); nested_unknown=collections.Counter(); unsafe_links=0
    with zipfile.ZipFile(path) as z:
        infos=z.infolist();need(len(infos)<=250000); names={}
        for i in infos:
            raw=i.filename[2:] if i.filename.startswith('./') else i.filename
            if raw in ('','.') and i.is_dir():continue
            n=safe_name(raw)
            need(n not in names); names[n]=i
        for n,i in names.items():
            if i.is_dir():continue
            total+=i.file_size;need(total<=MAX_UNCOMPRESSED)
            with z.open(i) as f: sha,hits=token_hits(iter(lambda:f.read(1024*1024),b''))
            mode=i.external_attr>>16
            found[n]=(sha,i.CRC,i.file_size)
            known=PUBLIC_FIXTURES.get(n)==sha if n in PUBLIC_FIXTURES else n==OFFICIAL_EMPTY_NPMRC and i.file_size==0 and not stat.S_ISLNK(mode)
            if secret_path(n):
                if known and not stat.S_ISLNK(mode):counts['knownPublicFixtureOrEmptyPath']+=1
                else:
                    unknown['sensitivePath:'+root_label(n)]+=1
                    for category in sensitive_categories(n):counts['unknownPathClass:'+category+':'+root_label(n)]+=1
            if hits:
                if known and n in VENDOR_TEST_CERTS:counts['knownPublicDevCertificateSignature']+=1
                else:
                    for category in hits:unknown['credentialSignature:'+category+':'+root_label(n)]+=1
            if stat.S_ISLNK(mode):
                need(i.file_size<=4096)
                target=z.read(i).decode('utf8','strict')
                dest=posixpath.normpath(posixpath.join(posixpath.dirname(n),target))
                if target.startswith('/') or dest.startswith('../') or dest=='..' or dest not in names:unsafe_links+=1
                counts['symlinkEntries']+=1
            ext=PurePosixPath(n).suffix.lower()
            if ext in ('.zip','.tgz','.tar','.gz','.xz','.7z','.rar','.bz2'):
                if n.startswith('project-source/') and ext=='.zip':counts['projectZipEntries']+=1
                elif n.startswith('assets/civil/') and ext=='.gz':counts['knownCivilDataGzip']+=1
                else:nested_unknown[root_label(n)]+=1
    return found,{'entriesScanned':len(found),'counts':dict(counts),'unknownSensitiveOrSignatureCounts':dict(unknown),'unsafeSymlinkCount':unsafe_links,'otherCompressedEntriesByRoot':dict(nested_unknown),'knownHighConfidenceSignatureChecksOnly':True}
def compare(old,new):
    need(old.stat().st_size==OLD_BYTES and sha_file(old)==OLD_SHA)
    oc=checksum(old);need(OLD_CRC in oc.values())
    a,old_safety=archive_safety_index(old);b,new_safety=archive_safety_index(new)
    # Provider can wrap archive root once; fail unless same exact required relative layout.
    need('server.js' in a and 'noderuntime/bin/node' in a and REQUIRED<=b.keys())
    common=set(a)&set(b)
    missing_names={p for p in a if p not in b and p.split('/')[0] in ROOTS}
    missing=collections.Counter(p.split('/')[0] for p in missing_names)
    expected_missing=VENDOR_TEST_CERTS|{OFFICIAL_EMPTY_NPMRC}
    changed={p for p in common if a[p]!=b[p]}; changed_roots=collections.Counter(p.split('/')[0] for p in changed)
    extras=collections.Counter(p.split('/')[0] for p in b if p not in a)
    old_other=collections.Counter(p.split('/')[0] in ROOTS for p in a if p not in b)
    categories={r:{'old':sum(p.split('/')[0]==r for p in a),'new':sum(p.split('/')[0]==r for p in b),'unchanged':sum(p.split('/')[0]==r and a[p]==b[p] for p in common)} for r in sorted(ROOTS)}
    # No filenames, file contents or archive links in public logs.
    return {'oldBytes':OLD_BYTES,'oldSHA256':OLD_SHA,'oldCRC64':oc,'candidateSHA256':sha_file(new),'oldFileCount':len(a),'newFileCount':len(b),'commonFileCount':len(common),'sameSHA256CRC32AndSizeCount':sum(a[p]==b[p] for p in common),'runtimeRootCounts':categories,'oldSafetyScan':old_safety,'newSafetyScan':new_safety,'allMissingRuntimePathsAreExactKnownExclusions':missing_names==expected_missing,'commonChangedByRoot':dict(changed_roots),'oldRuntimePathsMissingByRoot':dict(missing),'newPathsByRoot':dict(extras),'oldExcludedNonRuntimeCount':old_other[False],'runtimeMissingRequiresReview':missing_names!=expected_missing,'knownProjectAndCivilArchiveBytesUnchanged':all(a.get(p)==b.get(p) for p in REQUIRED if p.startswith(('project-source/','assets/civil/'))),'explicitlyNotReleaseApproval':True}
if __name__=='__main__':
    os.umask(0o077)
    try:
        p=argparse.ArgumentParser();p.add_argument('mode',choices=['make','compare']);p.add_argument('first',type=Path);p.add_argument('second',type=Path);a=p.parse_args()
        print(json.dumps(make(a.first,a.second) if a.mode=='make' else compare(a.first,a.second),sort_keys=True))
    except Exception as err:
        own=[{'function':f.name,'line':f.lineno} for f in traceback.extract_tb(err.__traceback__) if f.filename==__file__ or Path(f.filename).name=='xhs-linux-package-preflight.py']
        print(json.dumps({'state':'HOLD','failureType':type(err).__name__,'safeFrames':own,'uploaded':False}),file=sys.stderr)
        sys.exit(1)
