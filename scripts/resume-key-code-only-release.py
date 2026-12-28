"""Root-exclusive code-only release, exactly one existing FC3 Web function."""
import argparse, datetime, hashlib, importlib.util, inspect, json, logging, os, re, subprocess, sys, time, urllib.error, urllib.request
from pathlib import Path
spec=importlib.util.spec_from_file_location('stage',Path(__file__).with_name('xhs-stage-dual-archive.py'))
stage=importlib.util.module_from_spec(spec);spec.loader.exec_module(stage)
FUNCTION='fe-journey-main'
BASE='4032458804171525261'
CURRENT='7624255018721925099'
CANDIDATE='15215465259895713327'
ROLLBACK=CURRENT
STAGED={CURRENT:('fc-staging/xhs-selection-20261228-ed23a34d6bc849aebf50d73d97ff60c7/879db5c79010f44ed783288f8393c51c7f80128e5d712ab0135bb4d4e1330e3d.zip','879db5c79010f44ed783288f8393c51c7f80128e5d712ab0135bb4d4e1330e3d',107970943),CANDIDATE:('fc-staging/xhs-feedback-20261228-a1ba7075f72b4493bccd1f6f6eee08fa/e638534ace3ac5cf56969c67c65b325eb00a62128a22bbe9daf0eb277896de26.zip','e638534ace3ac5cf56969c67c65b325eb00a62128a22bbe9daf0eb277896de26',107972986)}
stage.KEYS=set() # this release never PUTs an object
FINGERPRINT='d369e6174cf136ae7592287d51d7f279cb160191d134d30ccb447ff2107da36c'
BASE_URL='https://fe-journey-main-ktantdfjcs.cn-hangzhou.fcapp.run'
MUTABLE_META={'codeChecksum','codeSize','lastModifiedTime','lastUpdateStatus','lastUpdateStatusReason','lastUpdateStatusReasonCode','state','stateReason','stateReasonCode'}
class Hold(Exception):pass
def need(ok, label):
    if not ok:raise Hold(label)
def emit(**kv):print(json.dumps(kv,sort_keys=True),flush=True)
def sdk():
    from alibabacloud_fc20230330.client import Client
    from alibabacloud_fc20230330 import models
    from alibabacloud_tea_openapi import models as open_models
    from darabonba.runtime import RuntimeOptions
    from darabonba.policy.retry import RetryOptions
    need('runtime' in inspect.signature(Client.update_function_with_options).parameters,'sdk_runtime_contract')
    def req(crc):
        choices={k:v[0] for k,v in STAGED.items()}
        need(crc in choices,'release_crc_outside_scope')
        body=models.UpdateFunctionInput(code=models.InputCodeLocation(checksum=crc,oss_bucket_name=stage.c.BUCKET,oss_object_name=choices[crc]))
        expected={'code':{'checksum':crc,'ossBucketName':stage.c.BUCKET,'ossObjectName':choices[crc]}}
        need(body.to_map()==expected,'sdk_not_code_only')
        request=models.UpdateFunctionRequest(body=body)
        need(request.to_map()=={'body':expected},'sdk_unexpected_request')
        return request
    # Explicitly disabled retries; inspect exact runtime contract, fail closed.
    retry=RetryOptions({"retryable":False,"maxAttempts":1})
    runtime=RuntimeOptions(retry_options=retry,autoretry=False,max_attempts=1,connect_timeout=10000,read_timeout=120000)
    need(runtime.autoretry is False and runtime.max_attempts==1 and retry.retryable is False and retry.max_attempts==1,'sdk_retry_not_disabled')
    req(CANDIDATE);req(ROLLBACK)
    return Client,models,open_models,runtime,req,retry
def client_for():
    Client,models,op,runtime,req,retry=sdk()
    account=os.environ['FC_ACCOUNT_ID']
    need(bool(re.fullmatch(r'\d{10,24}',account)) and bool(os.environ.get('FC_AK_ID')) and bool(os.environ.get('FC_AK_SECRET')),'existing_identity_missing')
    client=Client(op.Config(access_key_id=os.environ['FC_AK_ID'],access_key_secret=os.environ['FC_AK_SECRET'],endpoint=f'{account}.cn-hangzhou.fc.aliyuncs.com',protocol='HTTPS',retry_options=retry,connect_timeout=10000,read_timeout=120000))
    return client,models,runtime,req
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
    need(public['envKeyCount']==42,'environment_count_changed')
    public['envKeyCount']=63 # original pre-migration fingerprint; all non-env fields remain pinned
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
    if candidate:
        checks.extend([('/xhs-drafts/list',401,None,False,'xhs'),
            ('/xhs-drafts/detail?day=2000-01-01&channel=interview&slot=1',401,None,False,'xhs'),
            ('/xhs-drafts/image?day=2000-01-01&channel=interview&slot=1&id=synthetic',401,None,False,'xhs')])
    return all(request(*args) for args in checks)
def resume_guest():
    global SMOKE_OBSERVED_FAILURE
    opener=urllib.request.build_opener(urllib.request.ProxyHandler({}),NoRedirect())
    for method,status in (('GET',401),('OPTIONS',204)):
        response=None
        try:
            headers={'Origin':'https://www.agent-journey.cn','Cache-Control':'no-cache'}
            if method=='OPTIONS':headers.update({'Access-Control-Request-Method':'GET','Access-Control-Request-Headers':'token'})
            req=urllib.request.Request(BASE_URL+'/api/resume/analyses',headers=headers,method=method)
            try:response=opener.open(req,timeout=20)
            except urllib.error.HTTPError as e:response=e
            ok=response.status==status and 'no-store' in (response.headers.get('Cache-Control') or '') and response.headers.get('Access-Control-Allow-Origin')=='https://www.agent-journey.cn'
            if method=='GET' and ok:
                data=response.read(2049);ok=len(data)<=2048 and json.loads(data).get('code')=='LOGIN'
            if method=='OPTIONS':ok=ok and 'token' in (response.headers.get('Access-Control-Allow-Headers') or '').lower()
            emit(smoke='resume_guest',method=method,expected=status,status=response.status,passed=ok)
            if not ok:SMOKE_OBSERVED_FAILURE=True;return False
        except Exception:
            emit(smoke='resume_guest',method=method,expected=status,status=0,passed=False);return False
        finally:
            if response is not None:response.close()
    return True

def candidate_smoke():return smoke(True) and resume_guest()

def staged_readback():
    b=stage.bucket_client()
    stage.c.metadata(b)
    for crc,(key,sha,size) in STAGED.items():
        need(b.get_object_acl(key).acl=='private','staged_object_not_private')
        h=b.head_object(key)
        need(h.headers.get('x-oss-server-side-encryption')=='AES256' and str(h.headers.get('Content-Length'))==str(size),'staged_size_encryption_changed')
        stage.auth_readback(b,key,sha,size,crc)
        need(stage.c.anon(key,'GET')==403 and stage.c.anon(key,'HEAD')==403,'staged_public_access')
    emit(stagedReadbackBoth=True,private=True,anonymous403=True)
def stable_snapshot(client,models,before,expected,wait_limit=120):
    deadline=time.monotonic()+wait_limit;previous=None
    while time.monotonic()<deadline:
        try:
            s=snapshot(client,models,{before['crc'],expected})
            need(same_settings(before,s),'configuration_or_trigger_changed')
            need(s['crc'] in (before['crc'],expected),'unexpected_crc')
            if s['crc']==expected and metadata_eligible(s):
                need(s['mtime']!=before['mtime'],'updated_crc_without_modified_time')
                if previous is not None and same_stable_observation(previous,s):return s
                previous=s
            else:previous=None
        except Hold:raise
        except Exception:previous=None
        time.sleep(5)
    raise Hold('code_state_not_confirmed')
def once(client,runtime,req,crc):
    emit(stage='before_only_update',target=FUNCTION,requestedCRC=crc,requestBodyCodeOnly=True)
    try:
        response=client.update_function_with_options(FUNCTION,req(crc),{},runtime)
        accepted=response.status_code in (200,202)
        emit(stage='update_ack',acknowledged=accepted,status=response.status_code)
        return accepted
    except Exception as e:
        # No retry, never print exception text, URLs or response payloads.
        emit(stage='update_ack_unknown_or_rejected',status=stage.c.status(e),code=stage.c.code(e))
        return False
def run(mode):
    if mode=='sdk-only':
        sdk();emit(sdkContract=True,codeOnly=True,noAutomaticRetry=True,cloudCalls=0);return
    client,models,runtime,req=client_for()
    initial=snapshot(client,models)
    emit(stage='initial_status',statusSource=initial['statusSource'],currentCRC=initial['crc'] if initial['crc'] in (CURRENT,CANDIDATE,ROLLBACK) else 'unexpected',consistent=initial['consistent'],state=initial['state'] if initial['state'] in ('Active','Inactive','Pending','Failed','Updating') else ('absent' if initial['state'] is None or initial['state']=='' else 'other'),lastUpdateStatus=initial['update'] if initial['update'] in ('Successful','Failed','InProgress') else ('absent' if initial['update'] is None or initial['update']=='' else 'other'),modifiedTimePresent=bool(initial['mtime']))
    need(initial['crc']==CURRENT and metadata_eligible(initial) and bool(initial['mtime']),'old_runtime_not_ready_or_drifted')
    env=initial['config']['environmentVariables'];key=os.environ.get('RESUME_KEY')
    need(len(env)==42 and bool(key) and env.get('RESUME_KEY')==key and sum(len(k.encode())+len(v.encode()) for k,v in env.items())==3790 and len(json.dumps(env,ensure_ascii=False,separators=(',',':')).encode())==4043,'exact_environment_migration_not_verified')
    need(candidate_smoke(),'preexisting_public_smoke_failed')
    staged_readback()
    # Re-check repository/queue immediately before the last FC read and put.
    gate_env={k:os.environ[k] for k in ('PATH','GH_TOKEN','MODE','APPROVAL','GITHUB_RUN_ID','GITHUB_RUN_ATTEMPT') if k in os.environ}
    check=subprocess.run(['bash','scripts/resume-key-release-git-gate.sh'],env=gate_env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    need(check.returncode==0,'final_git_or_workflow_gate')
    before=snapshot(client,models)
    need(before['crc']==CURRENT and same_stable_observation(initial,before),'prewrite_state_changed')
    emit(preflight=True,oldCRC=CURRENT,immutable2CRC=BASE,configurationExactDuringPreflight=True,latestHttpTrigger=True,statusEvidence=before['statusMode'],baselineHealthActuallyVerified=True,twoStableMetadataObservations=True)
    if mode=='preflight':return
    need(os.environ.get('GITHUB_RUN_ATTEMPT')=='1' and os.environ.get('RELEASE_APPROVAL')=='xhs-feedback-web-code-only-1228','explicit_release_gate')
    # Root-approved tonight-only single-function window; no late write.
    need(datetime.datetime.now(datetime.timezone.utc)<datetime.datetime(2026,12,28,15,50,tzinfo=datetime.timezone.utc),'release_window_closed')
    ack=once(client,runtime,req,CANDIDATE)
    # With unknown ACK, never repeat candidate update. Only verify actual state.
    try:after=stable_snapshot(client,models,before,CANDIDATE)
    except Exception:
        # Reconcile current checksum and health once, never repeat candidate update.
        try:
            observed=snapshot(client,models)
            emit(reconciledKnownCRC=observed['crc'] if observed['crc'] in (CURRENT,CANDIDATE,ROLLBACK) else 'unexpected',metadataEligible=metadata_eligible(observed),settingsUnchanged=same_settings(before,observed),baselineHealthy=candidate_smoke() if metadata_eligible(observed) else False)
        except Exception:emit(reconciliationUnavailable=True)
        raise
    emit(candidateCRC=after['crc'],environmentUnchanged=before['config']['environmentVariables']==after['config']['environmentVariables'],configurationUnchanged=same_settings(before,after),triggerUnchanged=before['trigger']==after['trigger'],acknowledged=ack,statusEvidence=after['statusMode'],twoStableMetadataObservations=True)
    # Two bounded smoke rounds, no retries of mutation. Rollback only on actual
    # confirmed candidate and verified functional failure, never on drift.
    healthy=candidate_smoke();first_observed_failure=SMOKE_OBSERVED_FAILURE
    if not healthy:
        time.sleep(10);healthy=candidate_smoke()
    second_observed_failure=SMOKE_OBSERVED_FAILURE
    if healthy:
        final=snapshot(client,models);need(final['crc']==CANDIDATE and same_stable_observation(after,final) and same_settings(before,final),'final_configuration_or_crc_changed')
        emit(result='CANDIDATE_HEALTHY',codeOnly=True,environmentUnchanged=True,configurationUnchanged=True,triggerUnchanged=True,immutable2CRC=BASE)
        return
    # Root pre-authorizes one guarded fallback only on confirmed candidate with failed smoke.
    need(first_observed_failure and second_observed_failure,'functional_failure_not_confirmed_no_rollback')
    check=snapshot(client,models)
    need(check['crc']==CANDIDATE and same_stable_observation(after,check) and same_settings(before,check),'rollback_not_authorized_state')
    need(datetime.datetime.now(datetime.timezone.utc)<datetime.datetime(2026,12,28,15,59,tzinfo=datetime.timezone.utc),'rollback_window_closed')
    once(client,runtime,req,ROLLBACK)
    rolled=stable_snapshot(client,models,check,ROLLBACK)
    need(same_settings(before,rolled) and candidate_smoke(),'guarded_rollback_not_healthy')
    emit(result='ROLLED_BACK_TO_PREVIOUS',rollbackCRC=ROLLBACK,environmentUnchanged=True,configurationUnchanged=True,triggerUnchanged=True,immutable2CRC=BASE)
    raise Hold('candidate_failed_smoke_rollback_completed')
if __name__=='__main__':
    logging.disable(logging.CRITICAL);os.umask(0o077)
    parser=argparse.ArgumentParser();parser.add_argument('--mode',choices=('sdk-only','preflight','release'),required=True);args=parser.parse_args()
    try:run(args.mode)
    except Exception as e:
        emit(result='HOLD',reason=str(e) if isinstance(e,Hold) else 'unconfirmed_control_plane_or_preflight',status=stage.c.status(e),code=stage.c.code(e),noAutomaticRetry=True)
        sys.exit(1)
