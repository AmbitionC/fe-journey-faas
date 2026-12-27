"""Create sanitized ROLLBACK candidate, never upload/deploy. Original v2 hash unchanged."""
import importlib.util, io, json, os, stat, sys, zipfile, gzip, lzma, bz2, argparse, posixpath
from pathlib import Path,PurePosixPath
import tarfile
spec=importlib.util.spec_from_file_location('package_probe',Path(__file__).with_name('xhs-linux-package-preflight.py'))
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
EXCLUDE=m.VENDOR_TEST_CERTS|{m.OFFICIAL_EMPTY_NPMRC}
MAX_NESTED=200_000_000
COMPRESSED=('.zip','.gz','.xz','.bz2','.tgz','.tar','.7z','.rar')
def bounded_read(f):
    data=f.read(MAX_NESTED+1);m.need(len(data)<=MAX_NESTED);return data
def normalized(i):
    raw=i.filename[2:] if i.filename.startswith('./') else i.filename
    if raw in ('','.') and i.is_dir():return None
    return m.safe_name(raw)
def scan_nested(data,name,depth=0,budget=None):
    # Only authorized public packaged bytes. No extraction, no raw output.
    m.need(depth<=2)
    budget=budget if budget is not None else [0,0]
    suffix=PurePosixPath(name).suffix.lower()
    signatures=set()
    def inspect(n,buf):
        m.need(not m.secret_path(n));budget[0]+=len(buf);budget[1]+=1
        m.need(budget[0]<=MAX_NESTED and budget[1]<=10000)
        _,hit=m.token_hits([buf]);signatures.update(hit)
        if PurePosixPath(n).suffix.lower() in COMPRESSED:
            x,_,_=scan_nested(buf,n,depth+1,budget);signatures.update(x)
    if suffix=='.zip':
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            seen=set()
            for i in z.infolist():
                n=normalized(i)
                if n is None:continue
                m.need(n not in seen and not m.secret_path(n) and not stat.S_ISLNK(i.external_attr>>16))
                seen.add(n)
                if not i.is_dir():
                    m.need(i.file_size<=MAX_NESTED)
                    with z.open(i) as f:inspect(n,bounded_read(f))
    elif suffix in ('.tgz','.tar') or name.lower().endswith(('.tar.gz','.tar.xz','.tar.bz2')):
        with tarfile.open(fileobj=io.BytesIO(data),mode='r:*') as z:
            seen=set()
            for i in z:
                n=m.safe_name(i.name);m.need(n not in seen and not m.secret_path(n) and (i.isdir() or i.isfile()))
                seen.add(n)
                if i.isfile():
                    m.need(i.size<=MAX_NESTED)
                    with z.extractfile(i) as f:inspect(n,bounded_read(f))
    elif suffix in ('.gz','.xz','.bz2'):
        fn={'.gz':gzip.GzipFile,'.xz':lzma.LZMAFile,'.bz2':bz2.BZ2File}[suffix]
        opener=gzip.GzipFile(fileobj=io.BytesIO(data),mode='rb') if suffix=='.gz' else fn(io.BytesIO(data),'rb')
        with opener as f:inspect(PurePosixPath(name).name.removesuffix(suffix) or 'payload',bounded_read(f))
    else:m.need(False)
    return signatures,budget[0],budget[1]
def sanitize(old,out, candidate):
    m.need(old.stat().st_size==m.OLD_BYTES and m.sha_file(old)==m.OLD_SHA)
    original,safety=m.archive_safety_index(old);m.need(not safety['unsafeSymlinkCount'])
    unknown=safety['unknownSensitiveOrSignatureCounts']
    # Only non-runtime sensitive pathname flags may be removed. Any credential
    # signature, or a sensitive path in runtime beyond proven exclusions, stops.
    m.need(all(k=='sensitivePath:other' for k in unknown))
    m.need(safety['counts'].get('knownPublicFixtureOrEmptyPath')==4)
    m.need(EXCLUDE<=original.keys())
    for n in m.VENDOR_TEST_CERTS:m.need(original[n][0]==m.PUBLIC_FIXTURES[n])
    m.need(original[m.OFFICIAL_EMPTY_NPMRC][2]==0)
    fd=os.open(out,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600)
    original_modes={}; rollback_modes={}; nested_count=0;nested_bytes=0;nested_entries=0
    with os.fdopen(fd,'wb') as fh,zipfile.ZipFile(old) as z,zipfile.ZipFile(fh,'w',compression=zipfile.ZIP_DEFLATED,compresslevel=6) as w:
        infos={}
        for i in z.infolist():
            n=normalized(i)
            if n is not None: m.need(n not in infos);infos[n]=i
        for n,i in sorted(infos.items()):
            if n.split('/')[0] not in m.ROOTS or n in EXCLUDE:continue
            m.need(not m.secret_path(n))
            mode=i.external_attr>>16
            m.need(stat.S_ISREG(mode) or stat.S_ISDIR(mode) or stat.S_ISLNK(mode))
            if not i.is_dir():original_modes[n]=mode
            zi=zipfile.ZipInfo(n+('/' if i.is_dir() else ''),(1980,1,1,0,0,0));zi.create_system=i.create_system;zi.external_attr=i.external_attr;zi.compress_type=zipfile.ZIP_DEFLATED;zi._compresslevel=6
            if i.is_dir():w.writestr(zi,b'');continue
            if PurePosixPath(n).suffix.lower() in COMPRESSED:
                m.need(i.file_size<=MAX_NESTED)
                with z.open(i) as f: raw=bounded_read(f)
                hits,nb,ne=scan_nested(raw,n);m.need(not hits);nested_count+=1;nested_bytes+=nb;nested_entries+=ne
            with z.open(i) as f,w.open(zi,'w') as output:
                for part in iter(lambda:f.read(1024*1024),b''):output.write(part)
    actual,rs=m.archive_safety_index(out)
    required=set(n for n in original if n.split('/')[0] in m.ROOTS and n not in EXCLUDE)
    m.need(set(actual)==required and all(original[n]==actual[n] for n in actual))
    with zipfile.ZipFile(out) as z:
        for i in z.infolist():
            n=normalized(i)
            if n and not i.is_dir():rollback_modes[n]=i.external_attr>>16
    m.need(original_modes==rollback_modes)
    m.need(not rs['unknownSensitiveOrSignatureCounts'] and rs['unsafeSymlinkCount']==0 and m.REQUIRED-set(['dist/service/xhsDrafts/codec.js','dist/service/xhsDrafts/assets.js','dist/service/xhsDrafts/index.js','dist/function/xhsDrafts.js'])<=actual.keys())
    crc=m.checksum(out);m.need(crc['CRC-64/XZ']!=m.OLD_CRC and out.stat().st_size<=m.MAX_ARCHIVE)
    old_compressed={n:actual[n] for n in actual if PurePosixPath(n).suffix.lower() in COMPRESSED}
    if candidate is not None:
        candidate_index,_=m.archive_safety_index(candidate)
        candidate_compressed={n:candidate_index[n] for n in candidate_index if PurePosixPath(n).suffix.lower() in COMPRESSED}
        m.need(old_compressed==candidate_compressed)
    else:
        # Focused diagnostic asserts exactly the already reviewed R5 rollback.
        m.need(out.stat().st_size==107709200 and m.sha_file(out)=='b2f102b2379d2122fb163006f7fe83ddaacc1ac99f1e7e15583c58a1343b4b9c' and crc['CRC-64/XZ']=='4668581978986028578')
    return {'allCandidateCompressedBytesMatchScannedOld':True if candidate is not None else None,'focusedExactR5RollbackOnly':candidate is None,'originalSafetyPathClasses':{k:v for k,v in safety['counts'].items() if k.startswith('unknownPathClass:')},'oldRuntimeFileCount':len(required)+len(EXCLUDE),'rollbackRuntimeFileCount':len(actual),'runtimePathsEqualExceptThreeKnownExclusions':True,'allRetainedRuntimeBytesAndModesIdentical':True,'rollbackBytes':out.stat().st_size,'rollbackSha256':m.sha_file(out),'rollbackCRC64':crc,'newCRCNotOriginal':True,'nestedArchivesScanned':nested_count,'nestedExpandedBytesScanned':nested_bytes,'nestedEntriesScanned':nested_entries,'unknownSensitiveOrSignatureCounts':rs['unknownSensitiveOrSignatureCounts'],'unsafeLexicalSymlinkCount':rs['unsafeSymlinkCount'],'otherCompressedEntryCounts':rs['otherCompressedEntriesByRoot'],'uploaded':False}

def safe_extract(archive, dest):
    m.need(not dest.exists())
    dest.mkdir(mode=0o700);root=dest.resolve();links=[]
    with zipfile.ZipFile(archive) as z:
        for i in z.infolist():
            n=normalized(i)
            if n is None:continue
            m.need(n.split('/')[0] in m.ROOTS and not m.secret_path(n))
            p=root/n; mode=i.external_attr>>16
            if i.is_dir():
                p.mkdir(parents=True,exist_ok=True);continue
            p.parent.mkdir(parents=True,exist_ok=True)
            if stat.S_ISLNK(mode):
                m.need(i.file_size<=4096); target=z.read(i).decode('utf-8','strict')
                m.need(not os.path.isabs(target) and not posixpath.normpath(posixpath.join(posixpath.dirname(n),target)).startswith('../'))
                links.append((p,target));continue
            m.need(stat.S_ISREG(mode))
            fd=os.open(p,os.O_WRONLY|os.O_CREAT|os.O_EXCL,mode&0o777)
            with os.fdopen(fd,'wb') as f,z.open(i) as src:
                for part in iter(lambda:src.read(1024*1024),b''):f.write(part)
            p.chmod(mode&0o777)
    for p,target in links:p.symlink_to(target)
    for p,_ in links:
        target=p.resolve(strict=True);m.need(target.is_relative_to(root) and target.exists())
    print(json.dumps({'safeExtract':True,'internalResolvedLinks':len(links),'uploaded':False}))
if __name__=='__main__':
    os.umask(0o077)
    try:
        p=argparse.ArgumentParser();p.add_argument('mode',choices=['extract']);p.add_argument('archive',type=Path);p.add_argument('destination',type=Path);a=p.parse_args();safe_extract(a.archive,a.destination)
    except Exception as e:
        print(json.dumps({'state':'HOLD','failureType':type(e).__name__,'uploaded':False}));sys.exit(1)
