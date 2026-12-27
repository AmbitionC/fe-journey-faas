"""Read only current primary FC artifact, exact existing private rollback, and configuration; never update, stage or delete."""
import hashlib, importlib.util, inspect, json, logging, os, re, sys, urllib.error, urllib.request
from pathlib import Path
stage_spec=importlib.util.spec_from_file_location('stage',Path(__file__).with_name('xhs-stage-dual-archive.py'))
stage=importlib.util.module_from_spec(stage_spec);stage_spec.loader.exec_module(stage)
FUNCTION='fe-journey-main'
BASE='4032458804171525261'
CANDIDATE='15286732059237962890'
FINGERPRINT='d369e6174cf136ae7592287d51d7f279cb160191d134d30ccb447ff2107da36c'
BASE_URL='https://fe-journey-main-ktantdfjcs.cn-hangzhou.fcapp.run'
MUTABLE_META={'codeChecksum','codeSize','lastModifiedTime','lastUpdateStatus','lastUpdateStatusReason','lastUpdateStatusReasonCode','state','stateReason','stateReasonCode'}
class Hold(Exception): pass
def need(ok,label):
    if not ok: raise Hold(label)
def emit(**kv): print(json.dumps(kv,sort_keys=True),flush=True)
def client_for():
    from alibabacloud_fc20230330.client import Client
    from alibabacloud_fc20230330 import models
    from alibabacloud_tea_openapi.models import Config
    from darabonba.policy.retry import RetryOptions
    account=os.environ['FC_ACCOUNT_ID']; need(bool(re.fullmatch(r'\d{10,24}',account)),'identity')
    retry=RetryOptions({'retryable':False,'maxAttempts':1}); need(retry.retryable is False and retry.max_attempts==1,'retry')
    return Client(Config(access_key_id=os.environ['FC_AK_ID'],access_key_secret=os.environ['FC_AK_SECRET'],endpoint=f'{account}.cn-hangzhou.fc.aliyuncs.com',protocol='HTTPS',retry_options=retry,connect_timeout=10000,read_timeout=120000)),models
def snapshot(client,models,allowed_transition=None):
    f=client.get_function(FUNCTION,models.GetFunctionRequest(qualifier='LATEST')).body
    need(f is not None and f.function_name==FUNCTION,'unexpected_function')
    # The official image-cache lifecycle applies to Custom Container images.
    # ZIP custom-runtime actual R2/R3 responses omit both state fields.
    # Treat explicit enums normally; a strictly proven double-absence is
    # only an evidence class, never a fabricated Active/Successful value.
    state,update=f.state,f.last_update_status
    status_source='explicit_latest'
    status_mode='enum'
    if not state or not update:
        need(not state and not update,'partial_status_rejected')
        default=client.get_function(FUNCTION,models.GetFunctionRequest()).body
        need(default is not None and default.function_name==FUNCTION,'default_same_function_required')
        need({k:v for k,v in default.to_map().items() if k not in MUTABLE_META}=={k:v for k,v in f.to_map().items() if k not in MUTABLE_META} and str(default.code_checksum)==str(f.code_checksum) and default.last_modified_time==f.last_modified_time,'default_latest_metadata_mismatch')
        need(not default.state and not default.last_update_status,'status_presence_contradiction')
        for model in (f,default):
            need(model.runtime=='custom.debian10' and model.custom_container_config is None,'missing_status_not_reviewed_zip_runtime')
            need(not any(getattr(model,k,None) for k in ('state_reason','state_reason_code','last_update_status_reason','last_update_status_reason_code')),'missing_status_with_reason')
        status_mode='zip_double_absent'
        status_source='both_exact_same_function'
    need(not f.lock_info,'function_lock_present')
    current=client.get_function_code(FUNCTION,models.GetFunctionCodeRequest(qualifier='LATEST')).body
    old=client.get_function_code(FUNCTION,models.GetFunctionCodeRequest(qualifier='2')).body
    crc=str(current.checksum);function_crc=str(f.code_checksum)
    need(str(old.checksum)==BASE,'immutable_drift')
    consistent=crc==function_crc
    need(consistent or (allowed_transition is not None and crc in allowed_transition and function_crc in allowed_transition and (state!='Active' or update!='Successful')),'checksum_drift')
    trs=client.list_triggers(FUNCTION,models.ListTriggersRequest(limit=100)).body
    need(not trs.next_token and len(trs.triggers or [])==1,'unexpected_trigger_count')
    tr=trs.triggers[0]
    need(tr.trigger_type=='http' and tr.qualifier=='LATEST' and tr.http_trigger is not None,'trigger_not_http_latest')
    # Only compare configuration data in memory; never return it in output.
    full=f.to_map();config={k:v for k,v in full.items() if k not in MUTABLE_META}
    need('environmentVariables' in config and isinstance(config['environmentVariables'],dict),'environment_unavailable')
    runtime=f.custom_runtime_config
    public={k:getattr(f,k,None) for k in ('runtime','cpu','memory_size','disk_size','timeout','instance_concurrency')}
    public.update(commandExpected=runtime.command==['noderuntime/bin/node','server.js'],portExpected=runtime.port==9000,envKeyCount=len(f.environment_variables or {}),triggerCount=1,triggerTypes=['http'])
    need(hashlib.sha256(json.dumps(public,sort_keys=True).encode()).hexdigest()==FINGERPRINT,'nonsecret_configuration_drift')
    return {'crc':crc,'consistent':consistent,'config':config,'trigger':tr.to_map(),'state':state,'update':update,'statusSource':status_source,'statusMode':status_mode,'mtime':f.last_modified_time}
def same_settings(before,after):
    # Includes exact env values, role, tags, network, mounts, lifecycle, custom runtime and trigger detail. No serialization to logs/disk.
    return (before['config']==after['config'] and before['trigger']==after['trigger'])
def metadata_eligible(s):
    return s['consistent'] and (s.get('statusMode')=='zip_double_absent' and not s['state'] and not s['update'] or s.get('statusMode')!='zip_double_absent' and s['state']=='Active' and s['update']=='Successful')
def same_stable_observation(before,after):
    return before['crc']==after['crc'] and before['mtime']==after['mtime'] and before.get('statusMode')==after.get('statusMode') and before['state']==after['state'] and before['update']==after['update'] and same_settings(before,after) and metadata_eligible(after)
SMOKE_OBSERVED_FAILURE=False
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*args,**kw):raise Hold('unexpected_http_redirect')
def request(path,expected,origin=None,options=False,kind=None):
    global SMOKE_OBSERVED_FAILURE
    opener=urllib.request.build_opener(urllib.request.ProxyHandler({}),NoRedirect())
    headers={'Cache-Control':'no-cache'}
    if origin:headers['Origin']=origin
    if options:headers.update({'Access-Control-Request-Method':'GET','Access-Control-Request-Headers':'token'})
    resp=None
    try:
        req=urllib.request.Request(BASE_URL+path,headers=headers,method='OPTIONS' if options else 'GET')
        try:resp=opener.open(req,timeout=20)
        except urllib.error.HTTPError as e:resp=e
        status=resp.status
        ok=status==expected
        if origin:
            ok=ok and resp.headers.get('Access-Control-Allow-Origin')==origin and resp.headers.get('Access-Control-Allow-Credentials','').lower()=='true'
        if options:ok=ok and 'token' in resp.headers.get('Access-Control-Allow-Headers','').lower()
        if kind in ('nav','xhs') and ok:
            data=resp.read(4*1024*1024+1);ok=len(data)<=4*1024*1024
            if ok:
                body=json.loads(data)
                if kind=='nav':ok=body.get('success') is True and isinstance(body.get('data',{}).get('navData'),list)
                else:ok=body.get('success') is False and body.get('message')=='请先登录管理后台' and 'no-store' in resp.headers.get('Cache-Control','')
        if not ok:SMOKE_OBSERVED_FAILURE=True
        emit(smoke=kind or path.split('?')[0],method='OPTIONS' if options else 'GET',status=status,expected=expected,passed=bool(ok))
        return bool(ok)
    except Exception:
        emit(smoke=kind or path.split('?')[0],method='OPTIONS' if options else 'GET',status=0,expected=expected,passed=False)
        return False
    finally:
        if resp is not None:resp.close()
def smoke(candidate=False):
    # Never send model credentials, login, payment or real draft commands.
    global SMOKE_OBSERVED_FAILURE
    SMOKE_OBSERVED_FAILURE=False
    checks=[
        ('/api/ai/whoami',200,None,False,None),
        ('/copilotkit',410,None,False,None),
        ('/invest/access',401,None,False,None),
        ('/civil/data?name=positions&v=synthetic-invalid-version',409,None,False,None),
        ('/article/navList?module=knowledge',200,'https://www.agent-journey.cn',False,'nav'),
        ('/article/navList?module=knowledge',204,'https://www.agent-journey.cn',True,None),
        ('/invest/health',204,'https://invest-journey.cn',True,None)]
    if candidate:checks.append(('/xhs-drafts/list',401,None,False,'xhs'))
    return all(request(*args) for args in checks)

DEFAULTS={'GITHUB_API_BASE':'https://api.github.com/repos/AmbitionC/front-end-journey-resource','GITHUB_RAW_BASE':'https://raw.githubusercontent.com/AmbitionC/front-end-journey-resource/master','OSS_BUCKET':'font-end-journey-resources','OSS_REGION':'oss-cn-hangzhou','INVEST_DB_NAME':'invest','POS_ALERT_ISSUE':'285','POS_REVIEW_ISSUE':'286','MEMBERSHIP_FREE':'true','HEALTH_DB_NAME':'health','ALIPAY_RETURN_URL':'https://www.agent-journey.cn/developer'}

def check_current_code(client,models,sha,size,crc):
    meta=client.get_function_code(FUNCTION,models.GetFunctionCodeRequest(qualifier='LATEST')).body
    need(str(meta.checksum)==crc,'code_crc_changed')
    stage.a.validate_url(meta.url)
    opener=urllib.request.build_opener(urllib.request.ProxyHandler({}),stage.a.NoRedirect())
    h=hashlib.sha256();n=0;normal=0;reflected=stage.a.MASK
    with opener.open(urllib.request.Request(meta.url,headers={'Cache-Control':'no-cache'}),timeout=60) as resp:
        while True:
            chunk=resp.read(min(1024*1024,size-n+1))
            if not chunk:break
            n+=len(chunk);need(n<=size,'actual_code_size')
            h.update(chunk);normal,reflected=stage.a.update_crc(chunk,normal,reflected)
    need(n==size and h.hexdigest()==sha and str(reflected^stage.a.MASK)==crc,'actual_code_not_same_as_rollback')

def read_only_bucket():
    oss2,requests=stage.sdk()
    import urllib.parse
    class ReadOnly(requests.Session):
        def __init__(self):
            super().__init__();self.trust_env=False;self.mount('https://',requests.adapters.HTTPAdapter(max_retries=0))
        def request(self,method,url,**kwargs):
            u=urllib.parse.urlsplit(url)
            need(method.upper() in ('GET','HEAD') and u.scheme=='https' and u.hostname==stage.c.BUCKET+'.oss-cn-hangzhou.aliyuncs.com' and u.port in (None,443) and not u.username and not u.password,'read_only_bucket_endpoint')
            kwargs['allow_redirects']=False;need(not kwargs.get('proxies'),'proxy')
            return super().request(method,url,**kwargs)
    sess=oss2.Session();sess.session.close();sess.session=ReadOnly()
    return oss2.Bucket(oss2.AuthV4(os.environ['FC_AK_ID'],os.environ['FC_AK_SECRET']),stage.c.ENDPOINT,stage.c.BUCKET,region='cn-hangzhou',connect_timeout=30,session=sess)

def main():
    client,models=client_for();before=snapshot(client,models)
    need(before['crc']==CANDIDATE and metadata_eligible(before),'current_crc_or_state')
    env=before['config']['environmentVariables']
    need(isinstance(env,dict) and all(isinstance(k,str) and isinstance(v,str) for k,v in env.items()),'environment_type_drift')
    checks={k:{'present':k in env,'exact':env.get(k)==v,'trimExact':isinstance(env.get(k),str) and env[k].strip()==v,'type':type(env.get(k)).__name__} for k,v in DEFAULTS.items()}
    candidate={k:v for k,v in env.items() if k not in DEFAULTS};candidate['RESUME_KEY']='x'*44
    def raw(m):return sum(len(k.encode())+len(v.encode()) for k,v in m.items())
    def compact(m):return len(json.dumps(m,ensure_ascii=False,separators=(',',':')).encode())
    eligible=len(env)==51 and all(c['exact'] for c in checks.values()) and 'RESUME_KEY' not in env and raw(candidate)<=4096 and compact(candidate)<=4096
    emit(actualCrc=CANDIDATE,actualEnvCount=len(env),raw=raw(env),compactJson=compact(env),plannedEnvCount=len(candidate),plannedRaw=raw(candidate),plannedJson=compact(candidate),defaultChecks=checks,rootAbsent='RESUME_KEY' not in env,maskCount=sum(bool(re.fullmatch(r'\*+',v)) for v in env.values()),envMigrationEligible=eligible)
    # Existing code/rollback is independent of future configuration eligibility. No mutation.
    _,sha,size,crc=stage.OBJECTS[0];need(crc==CANDIDATE,'invalid_staged_rollback')
    b=read_only_bucket();stage.c.metadata(b);key=stage.PREFIX+sha+'.zip'
    need(b.get_object_acl(key).acl=='private','rollback_acl');head=b.head_object(key)
    need(head.headers.get('x-oss-server-side-encryption')=='AES256' and str(head.headers.get('Content-Length'))==str(size),'rollback_encryption_length')
    stage.auth_readback(b,key,sha,size,crc);need(stage.c.anon(key,'GET')==403 and stage.c.anon(key,'HEAD')==403,'rollback_public')
    check_current_code(client,models,sha,size,crc)
    need(smoke(True),'existing_guest_smoke')
    after=snapshot(client,models);need(same_stable_observation(before,after),'configuration_or_code_changed')
    emit(currentMatchesExistingPrivateRollback=True,sha256=sha,crc64xz=crc,bytes=size,sameConfiguration=True,immutable2Unchanged=True,guestSmoke=True,anonymous403=True,writeOperations=0)

if __name__=='__main__':
    logging.disable(logging.CRITICAL)
    try: main()
    except Hold as e: emit(state='HOLD',reason=str(e));sys.exit(1)
    except Exception: emit(state='HOLD',reason='read_only_probe_failed');sys.exit(1)
