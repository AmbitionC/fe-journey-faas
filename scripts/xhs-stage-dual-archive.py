"""One-shot exact reviewed private code staging. No FC mutation, no delete."""
import argparse, hashlib, importlib.util, json, logging, os, re, stat, sys, urllib.parse, zipfile
from pathlib import Path

def load(filename, alias):
    spec=importlib.util.spec_from_file_location(alias,Path(__file__).with_name(filename))
    mod=importlib.util.module_from_spec(spec);spec.loader.exec_module(mod);return mod
m=load('xhs-linux-package-preflight.py','package_contract')
r=load('xhs-rollback-sanitize.py','rollback_contract')
c=load('xhs-stage-oss-contract.py','oss_contract')
a=load('xhs-archive-reference-preflight.py','crc_contract')
PREFIX='fc-staging/xhs-20261227-fd2f8f9e0280c41e4477c5e967053fae/'
OBJECTS=(
 ('candidate.zip','e1cfc51409a6c46d228351c77380f7204d7aedd418be89161dc374069a47370f',107927830,'15286732059237962890'),
 ('rollback-guarded.zip','b800f5efdd845931ea1a6f545c05b877e4cfa672cdf134a7019c5c6a1ebf0506',107709302,'3436593123522665243'),
)
KEYS={PREFIX+sha+'.zip' for _,sha,_,_ in OBJECTS}
require=c.require
def exact(path,sha,size,crc):
    require(stat.S_ISREG(path.lstat().st_mode) and not path.is_symlink() and path.stat().st_size==size,'archive_not_exact_regular_file')
    require(m.sha_file(path)==sha and m.checksum(path)['CRC-64/XZ']==crc,'archive_sha_crc_mismatch')
def verify(directory, deep=True):
    compressed=[]
    for name,sha,size,crc in OBJECTS:
        path=directory/name; exact(path,sha,size,crc)
        if deep:
            index,scan=m.archive_safety_index(path)
            require(not scan['unknownSensitiveOrSignatureCounts'] and not scan['unsafeSymlinkCount'],'archive_safety_failed')
            require(index['dist/eval/cli.js'][0]=='9868ffb59deb680042dba9bc676e6e12eb298d7f8fdfcf98d1720464c72624d3','archive_cli_guard_changed')
            compressed.append({n:v for n,v in index.items() if Path(n).suffix.lower() in r.COMPRESSED})
            count=0; expanded=0
            with zipfile.ZipFile(path) as zz:
                for n in compressed[-1]:
                    with zz.open(n) as f: data=r.bounded_read(f)
                    hits,num_bytes,num_entries=r.scan_nested(data,n)
                    require(not hits,'nested_archive_safety_failed')
                    count+=num_entries;expanded+=num_bytes
            print(json.dumps({'verifiedArchive':name,'sha256':sha,'bytes':size,'crc64xz':crc,'nestedEntriesScanned':count,'nestedExpandedBytes':expanded,'unknownSensitiveOrSignatureCounts':{},'uploaded':False}),flush=True)
    if deep:
        require(compressed[0]==compressed[1],'compressed_archive_bytes_differ')
    return True
def sdk():
    import oss2,requests
    require(oss2.__version__=='2.19.1','unexpected_sdk_version')
    for name in ('get_bucket_acl','get_bucket_public_access_block','get_bucket_policy','get_bucket_versioning','list_bucket_access_points','get_object','put_object','head_object','get_object_acl'):
        require(callable(getattr(oss2.Bucket,name,None)),'sdk_contract_missing')
    return oss2,requests
def bucket_client():
    oss2,requests=sdk()
    require(os.environ.get('FC_AK_ID') and os.environ.get('FC_AK_SECRET'),'existing_deployment_identity_missing')
    class FixedSession(requests.Session):
        def __init__(self):
            super().__init__(); self.trust_env=False; self.puts=set()
            self.mount('https://', requests.adapters.HTTPAdapter(max_retries=0))
        def request(self, method, url, **kwargs):
            u=urllib.parse.urlsplit(url); method=method.upper()
            require(u.scheme=='https' and u.hostname==c.BUCKET+'.oss-cn-hangzhou.aliyuncs.com' and u.port in (None,443) and u.username is None and u.password is None,'authenticated_endpoint_changed')
            require(method in ('GET','HEAD','PUT'),'forbidden_http_method')
            if method=='PUT':
                key=urllib.parse.unquote(u.path.lstrip('/'))
                require(key in KEYS and key not in self.puts and not u.query,'unexpected_or_repeat_put')
                self.puts.add(key)
            kwargs['allow_redirects']=False
            require(not kwargs.get('proxies'),'authenticated_proxy_not_allowed')
            return super().request(method,url,**kwargs)
    sess=oss2.Session();sess.session.close();sess.session=FixedSession()
    return oss2.Bucket(oss2.AuthV4(os.environ['FC_AK_ID'],os.environ['FC_AK_SECRET']),c.ENDPOINT,c.BUCKET,region='cn-hangzhou',connect_timeout=30,session=sess)
def absent(bucket,key):
    try:result=bucket.get_object(key)
    except Exception as e:
        require(c.missing(e),'prewrite_absence_not_confirmed')
        return
    # Exact pre-registered key should not exist. Do not read or overwrite.
    try:result.close()
    except Exception:pass
    require(False,'key_already_exists')
def auth_readback(bucket,key,sha,size,crc):
    response=bucket.get_object(key)
    h=hashlib.sha256(); normal=0; reflected=a.MASK; count=0
    try:
        while True:
            chunk=response.read(min(1024*1024,size-count+1))
            if not chunk:break
            count+=len(chunk);require(count<=size,'readback_length_exceeds_expected')
            h.update(chunk);normal,reflected=a.update_crc(chunk,normal,reflected)
    finally:
        try:response.close()
        except Exception:pass
    require(count==size and h.hexdigest()==sha and str(reflected^a.MASK)==crc,'readback_sha_crc_size_mismatch')
def stage(directory,bucket):
    # Local exact precheck and metadata precede the first write. Caller ran deep verification without secrets.
    verify(directory,deep=False)
    result=c.metadata(bucket)
    for key in sorted(KEYS):
        absent(bucket,key)
        require(c.anon(key,'HEAD') in (403,404),'anonymous_preexisting_object')
    print(json.dumps({'stage':'metadata_prewrite','metadata':result,'bothExactKeysAbsent':True,'keys':sorted(KEYS)}),flush=True)
    for name,sha,size,crc in OBJECTS:
        key=PREFIX+sha+'.zip'; path=directory/name
        print(json.dumps({'stage':'before_only_put','key':key,'sha256':sha,'bytes':size,'crc64xz':crc}),flush=True)
        with path.open('rb') as body:
            put=bucket.put_object(key,body,headers={'x-oss-object-acl':'private','x-oss-forbid-overwrite':'true','x-oss-server-side-encryption':'AES256','Content-Type':'application/zip','Content-Length':str(size),'Cache-Control':'no-store'})
        require(put.status==200,'put_ack_not_confirmed')
        require(bucket.get_object_acl(key).acl=='private','private_object_acl_not_confirmed')
        head=bucket.head_object(key)
        require(head.headers.get('x-oss-server-side-encryption')=='AES256' and str(head.headers.get('Content-Length'))==str(size),'sse_or_length_not_confirmed')
        auth_readback(bucket,key,sha,size,crc)
        get_status=c.anon(key,'GET');head_status=c.anon(key,'HEAD')
        require(get_status==403 and head_status==403,'anonymous_not_rejected')
        print(json.dumps({'stage':'verified_private_staged','key':key,'sha256':sha,'bytes':size,'crc64xz':crc,'objectAcl':'private','sse':'AES256','authorizedFullReadback':True,'anonymousGet':get_status,'anonymousHead':head_status}),flush=True)
    print(json.dumps({'stage':'both_verified','stagedObjects':2,'productionDeployment':False,'merge':False,'cleanup':'manual_root_only_24h_stable_review_by_72h'}),flush=True)
if __name__=='__main__':
    logging.disable(logging.CRITICAL);os.umask(0o077)
    p=argparse.ArgumentParser();p.add_argument('--mode',choices=('sdk-only','verify','stage'),required=True);p.add_argument('--directory',type=Path);args=p.parse_args()
    try:
        if args.mode=='sdk-only':
            sdk();print(json.dumps({'sdkContract':True,'cloudCalls':0,'uploaded':False}))
        elif args.mode=='verify':
            require(args.directory is not None,'directory_required');verify(args.directory)
        else:
            require(args.directory is not None and os.environ.get('GITHUB_RUN_ATTEMPT')=='1','first_attempt_only')
            require(os.environ.get('STAGE_APPROVAL')=='xhs-reviewed-dual-stage-1227','explicit_stage_approval_required')
            stage(args.directory,bucket_client())
    except Exception as e:
        print(json.dumps({'state':'HOLD','reason':str(e) if isinstance(e,c.Gate) else 'unconfirmed_stage_or_precheck','status':c.status(e),'code':c.code(e),'no_retry_no_delete':True,'keys':sorted(KEYS)}),flush=True)
        sys.exit(1)
