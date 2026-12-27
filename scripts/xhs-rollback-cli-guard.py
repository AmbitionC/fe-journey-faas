"""Create an explicitly modified fallback archive, never upload or deploy."""
import hashlib, importlib.util, json, os, stat, sys, zipfile
from pathlib import Path
spec=importlib.util.spec_from_file_location('safety',Path(__file__).with_name('xhs-linux-package-preflight.py'))
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
R5_SHA='b2f102b2379d2122fb163006f7fe83ddaacc1ac99f1e7e15583c58a1343b4b9c'
CLI='dist/eval/cli.js'
OLD='abbde94824ec0c1a7eccb9bfc25c8aa033714a657730a6e3bb0f9571fcbca824'
NEW='9868ffb59deb680042dba9bc676e6e12eb298d7f8fdfcf98d1720464c72624d3'
TAIL=b"main().catch((e) => {\n    console.error('eval failed', e);\n    process.exit(1);\n});\n"
GUARDED=b"// Midway discovers and imports compiled modules at startup. Only the explicit\n// offline eval command may execute this CLI and call the model.\nif (require.main === module) {\n    main().catch((e) => {\n        console.error('eval failed', e);\n        process.exit(1);\n    });\n}\n"
def sha(b): return hashlib.sha256(b).hexdigest()
def guarded(b):
    m.need(sha(b)==OLD and b.endswith(TAIL) and b.count(TAIL)==1)
    new=b[:-len(TAIL)]+GUARDED
    m.need(sha(new)==NEW)
    return new
def patch(source,dest):
    m.need(source.stat().st_size==107709200 and m.sha_file(source)==R5_SHA)
    original, oldscan=m.archive_safety_index(source)
    m.need(not oldscan['unknownSensitiveOrSignatureCounts'] and not oldscan['unsafeSymlinkCount'])
    fd=os.open(dest,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
    oldm={};newm={}
    with os.fdopen(fd,'wb') as f, zipfile.ZipFile(source) as z, zipfile.ZipFile(f,'w',compression=zipfile.ZIP_DEFLATED,compresslevel=6) as out:
        for i in z.infolist():
            m.need(i.filename not in oldm)
            oldm[i.filename]=i.external_attr
            zi=zipfile.ZipInfo(i.filename,i.date_time);zi.create_system=i.create_system;zi.external_attr=i.external_attr;zi.compress_type=zipfile.ZIP_DEFLATED;zi._compresslevel=6
            if i.filename==CLI:
                m.need(stat.S_ISREG(i.external_attr>>16) and i.file_size==1861)
                out.writestr(zi,guarded(z.read(i))); continue
            if i.is_dir():out.writestr(zi,b'');continue
            with z.open(i) as src,out.open(zi,'w') as target:
                for chunk in iter(lambda:src.read(1024*1024),b''):target.write(chunk)
    actual, scan=m.archive_safety_index(dest)
    with zipfile.ZipFile(dest) as z:
        for i in z.infolist():
            m.need(i.filename not in newm)
            newm[i.filename]=i.external_attr
    m.need(oldm==newm and original.keys()==actual.keys() and {n for n in original if original[n]!=actual[n]}=={CLI})
    m.need(actual[CLI][0]==NEW and not scan['unknownSensitiveOrSignatureCounts'] and not scan['unsafeSymlinkCount'])
    print(json.dumps({'originalR5FileCount':len(original),'changedRuntimeFileCount':1,'oneKnownOfflineCliGuard':True,'archiveModesAndPathsIdentical':True,'remainingFileBytesIdentical':True,'rollbackModifiedNotOriginalV2':True,'oldCliSHA256':OLD,'guardedCliSHA256':NEW,'rollbackBytes':dest.stat().st_size,'rollbackSHA256':m.sha_file(dest),'rollbackCRC64':m.checksum(dest),'unknownSensitiveOrSignatureCounts':scan['unknownSensitiveOrSignatureCounts'],'uploaded':False}))
if __name__=='__main__':
    os.umask(0o077)
    try:patch(Path(sys.argv[1]),Path(sys.argv[2]))
    except Exception as e:
        print(json.dumps({'state':'HOLD','type':type(e).__name__,'uploaded':False}))
        sys.exit(1)
