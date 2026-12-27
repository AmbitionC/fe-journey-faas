"""Stage exactly one already-reviewed no-secret single-key resume archive, no FC mutation or delete."""
import hashlib, importlib.util, json, logging, os, stat, sys, zipfile
from pathlib import Path
spec=importlib.util.spec_from_file_location('stage',Path(__file__).with_name('xhs-stage-dual-archive.py'))
s=importlib.util.module_from_spec(spec);spec.loader.exec_module(s)
OLD=('compat.zip','947f4b4a05e660ec6bd74f72087944f1446841c3b824d61a69562a92712292d5',107928773,'2751204348142114533')
OLD_KEY='fc-staging/resume-compat-20261227-360a55dad605f2b3308d525942dfbdde/'+OLD[1]+'.zip'
NEW=('candidate.zip','047e8832188cd308be7c569e065b8676da98de1ba8e7df17570b3205844f8cc0',107970291,'6611028036380036793')
PREFIX='fc-staging/resume-key-20261227-e1b971104354466505ddf5b8903aa6b6/'
NEW_KEY=PREFIX+NEW[1]+'.zip'
s.KEYS={NEW_KEY} # HTTP session only permits this exact one PUT.

def modes(path):
    with zipfile.ZipFile(path) as z:
        return {i.filename.rstrip('/'):(i.external_attr>>16) for i in z.infolist() if not i.is_dir()}

def compare(old,new):
    s.exact(old,*OLD[1:]);s.exact(new,*NEW[1:])
    a,sa=s.m.archive_safety_index(old);b,sb=s.m.archive_safety_index(new)
    s.require(not sa['unknownSensitiveOrSignatureCounts'] and not sb['unknownSensitiveOrSignatureCounts'] and not sa['unsafeSymlinkCount'] and not sb['unsafeSymlinkCount'],'archive_safety_failed')
    common=set(a)&set(b); added=set(b)-set(a); deleted=set(a)-set(b)
    changed={k for k in common if a[k]!=b[k]}
    expected={'dist/service/resume/'+name+suffix for name in ('auth','client','http','input','prompt/index','report','runtime','shared','standalone','store','vault') for suffix in ('.js','.d.ts')}
    allowed_changed={'server.js','dist/config/config.default.js','dist/config/config.default.d.ts','dist/config/llmModel.js','dist/config/llmModel.d.ts'}
    s.require(not deleted and added==expected and 'server.js' in changed and changed<=allowed_changed,'unexpected_runtime_delta')
    am,bm=modes(old),modes(new);s.require(all(am[k]==bm[k] for k in common),'runtime_mode_delta')
    ac={k:v for k,v in a.items() if Path(k).suffix.lower() in s.r.COMPRESSED};bc={k:v for k,v in b.items() if Path(k).suffix.lower() in s.r.COMPRESSED}
    s.require(ac==bc,'nested_compressed_changed')
    count=0
    with zipfile.ZipFile(new) as z:
        for k in bc:
            with z.open(k) as f:data=s.r.bounded_read(f)
            hits,_,entries=s.r.scan_nested(data,k);s.require(not hits,'nested_secret_detected');count+=entries
    print(json.dumps({'exactRuntimeDelta':True,'commonFiles':len(common),'changed':len(changed),'added':len(added),'removed':0,'allExistingModesUnchanged':True,'nestedCompressedExact':True,'nestedEntriesScanned':count,'secretHits':0,'unsafeSymlinks':0}),flush=True)

def download_old(bucket,path):
    result=bucket.get_object(OLD_KEY)
    fd=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600);total=0
    try:
        with os.fdopen(fd,'wb') as f:
            while True:
                chunk=result.read(min(1024*1024,OLD[2]-total+1))
                if not chunk:break
                total+=len(chunk);s.require(total<=OLD[2],'rollback_length');f.write(chunk)
    finally:result.close()
    s.exact(path,*OLD[1:])

def main(directory):
    s.require(os.environ.get('STAGE_APPROVAL')=='resume-key-reviewed-stage-1227','stage_approval_missing')
    candidate=directory/NEW[0];s.exact(candidate,*NEW[1:]);bucket=s.bucket_client();s.c.metadata(bucket)
    old=directory/'existing-compat-rollback.zip';download_old(bucket,old)
    s.require(bucket.get_object_acl(OLD_KEY).acl=='private' and s.c.anon(OLD_KEY,'GET')==403 and s.c.anon(OLD_KEY,'HEAD')==403,'old_object_private')
    compare(old,candidate)
    s.absent(bucket,NEW_KEY);s.require(s.c.anon(NEW_KEY,'HEAD') in (403,404),'unexpected_preexisting_key')
    print(json.dumps({'beforeSinglePut':NEW_KEY,'sha256':NEW[1],'bytes':NEW[2],'crc64xz':NEW[3]}),flush=True)
    with candidate.open('rb') as body:
        v=bucket.put_object(NEW_KEY,body,headers={'x-oss-object-acl':'private','x-oss-forbid-overwrite':'true','x-oss-server-side-encryption':'AES256','Content-Type':'application/zip','Content-Length':str(NEW[2]),'Cache-Control':'no-store'})
    s.require(v.status==200,'put_ack_not_confirmed')
    s.require(bucket.get_object_acl(NEW_KEY).acl=='private','new_private_acl')
    h=bucket.head_object(NEW_KEY);s.require(h.headers.get('x-oss-server-side-encryption')=='AES256' and str(h.headers.get('Content-Length'))==str(NEW[2]),'new_sse_or_size')
    s.auth_readback(bucket,NEW_KEY,*NEW[1:]);s.require(s.c.anon(NEW_KEY,'GET')==403 and s.c.anon(NEW_KEY,'HEAD')==403,'anonymous_read')
    print(json.dumps({'verifiedPrivateStage':NEW_KEY,'sha256':NEW[1],'bytes':NEW[2],'crc64xz':NEW[3],'private':True,'SSE':'AES256','authorizedExactReadback':True,'anonymousGetHead403':True,'productionDeployment':False}),flush=True)

if __name__=='__main__':
    logging.disable(logging.CRITICAL);os.umask(0o077)
    try:main(Path(sys.argv[1]))
    except Exception:print(json.dumps({'state':'HOLD','key':NEW_KEY,'unknownAckNeverRetryOrDelete':True,'productionDeployment':False}));sys.exit(1)
