"""One environment-only update on the existing compatibility FC. Never update code, role, trigger or any other function."""
import argparse,base64,datetime,hashlib,inspect,json,logging,os,re,subprocess,sys,time,urllib.error,urllib.request
FUNCTION='fe-journey-main'
BASE='4032458804171525261'
CURRENT='2751204348142114533'
FINGERPRINT='d369e6174cf136ae7592287d51d7f279cb160191d134d30ccb447ff2107da36c'
BASE_URL='https://fe-journey-main-ktantdfjcs.cn-hangzhou.fcapp.run'
MUTABLE_META={'codeChecksum','codeSize','lastModifiedTime','lastUpdateStatus','lastUpdateStatusReason','lastUpdateStatusReasonCode','state','stateReason','stateReasonCode'}
class Hold(Exception):pass
def need(ok,label):
    if not ok:raise Hold(label)
def emit(**kv):print(json.dumps(kv,sort_keys=True),flush=True)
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
    need(public['envKeyCount'] in (42,63),'unexpected_env_count')
    public['envKeyCount']=63 # normalization applies to count only, all other metadata must stay pinned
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
EMPTY=set('ALIPAY_GATEWAY DM_SMTP_HOST EMBEDDING_API_KEY HEALTH_VISION_API_KEY HEALTH_VISION_BASE_URL HEALTH_VISION_MODEL INVEST_ADMIN_PHONE PAY_NOTIFY_EMAIL PAY_NOTIFY_SMS_SIGN PAY_NOTIFY_SMS_TEMPLATE POS_ALERT_MENTION PROJECT_TRIAL_TOKEN_DAILY'.split())
PROTECTED=set('ALIPAY_NOTIFY_URL COACH_AGENTIC_ENABLED ENTITLEMENT_ENABLED MISSION_ENABLED REVIEW_ENABLED PLAN_ENABLED PLAN_AI_ENABLED COHORT_ENABLED EMBEDDING_ENABLED NODE_ENV'.split())
def sizes(m):return (len(m),sum(len(k.encode())+len(v.encode()) for k,v in m.items()),len(json.dumps(m,ensure_ascii=False,separators=(',',':')).encode()))
def plan(old,key):
    need(isinstance(old,dict) and all(isinstance(k,str) and isinstance(v,str) for k,v in old.items()),'env_type')
    need(sizes(old)==(63,4343,4722) and 'RESUME_KEY' not in old,'original_map_shape_or_root_drift')
    need(all(old.get(k)==v for k,v in DEFAULTS.items()) and all(k in old and old[k]=='' for k in EMPTY),'one_of_22_not_exact')
    need(PROTECTED<=old.keys(),'protected_fields_missing')
    valid=False
    try:
        decoded=base64.b64decode(key,validate=True);valid=len(decoded)==32 and base64.b64encode(decoded).decode()==key
    except Exception:pass
    need(valid and key not in old.values(),'independent_root_invalid')
    candidate={k:v for k,v in old.items() if k not in set(DEFAULTS)|EMPTY};candidate['RESUME_KEY']=key
    need(sizes(candidate)==(42,3790,4043) and all(candidate.get(k)==old[k] for k in old if k not in set(DEFAULTS)|EMPTY),'candidate_shape_or_unchanged_values')
    return candidate

def sdk():
    from alibabacloud_fc20230330.client import Client
    from alibabacloud_fc20230330 import models
    from alibabacloud_tea_openapi.models import Config
    from darabonba.runtime import RuntimeOptions
    from darabonba.policy.retry import RetryOptions
    retry=RetryOptions({'retryable':False,'maxAttempts':1});runtime=RuntimeOptions(retry_options=retry,autoretry=False,max_attempts=1,connect_timeout=10000,read_timeout=120000)
    need(runtime.autoretry is False and runtime.max_attempts==1 and retry.retryable is False and retry.max_attempts==1,'retry_contract')
    def request(env):
        body=models.UpdateFunctionInput(environment_variables=env)
        expected={'environmentVariables':env}
        need(body.to_map()==expected,'sdk_not_environment_only')
        req=models.UpdateFunctionRequest(body=body);need(req.to_map()=={'body':expected},'sdk_request_unexpected');return req
    request({'SYNTHETIC_ONLY':'x'})
    return Client,models,Config,retry,runtime,request

def without_env(s):return {k:v for k,v in s['config'].items() if k!='environmentVariables'}
def same_nonenv(before,after):return without_env(before)==without_env(after) and before['trigger']==after['trigger'] and before['crc']==after['crc']==CURRENT

def run(mode):
    Client,models,Config,retry,runtime,request=sdk()
    if mode=='sdk-only':emit(sdkContract=True,environmentOnly=True,noAutomaticRetry=True,cloudCalls=0);return
    account=os.environ['FC_ACCOUNT_ID'];need(bool(re.fullmatch(r'\d{10,24}',account)),'identity')
    client=Client(Config(access_key_id=os.environ['FC_AK_ID'],access_key_secret=os.environ['FC_AK_SECRET'],endpoint=f'{account}.cn-hangzhou.fc.aliyuncs.com',protocol='HTTPS',retry_options=retry,connect_timeout=10000,read_timeout=120000))
    before=snapshot(client,models);need(before['crc']==CURRENT and metadata_eligible(before),'compat_not_current')
    old=before['config']['environmentVariables'];candidate=plan(old,os.environ.get('RESUME_KEY',''))
    need(smoke(True),'preexisting_guest_smoke_failed')
    gate_env={k:os.environ[k] for k in ('PATH','GH_TOKEN','GITHUB_RUN_ID','GITHUB_RUN_ATTEMPT') if k in os.environ}
    need(subprocess.run(['bash','scripts/resume-env-only-git-gate.sh'],env=gate_env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode==0,'git_or_workflow_gate')
    final=snapshot(client,models);need(same_stable_observation(before,final),'prewrite_config_drift')
    emit(preflight=True,compatCRC=CURRENT,oldSize=sizes(old),nextSize=sizes(candidate),exact22=True,allOtherEnvironmentValuesUnchanged=True,triggerUnchanged=True,scope='environmentOnly')
    need(os.environ.get('GITHUB_RUN_ATTEMPT')=='1' and os.environ.get('RELEASE_APPROVAL')=='resume-main-env-only-1227','explicit_approval')
    need(datetime.datetime.now(datetime.timezone.utc)<datetime.datetime(2026,12,27,17,0,tzinfo=datetime.timezone.utc),'release_window_closed')
    emit(stage='before_only_update',requestBodyEnvironmentOnly=True)
    ack=False
    try:
        response=client.update_function_with_options(FUNCTION,request(candidate),{},runtime)
        ack=response.status_code in (200,202);emit(acknowledged=ack)
    except Exception:emit(acknowledged=False,unknownOutcome=True)
    # Never retry the mutation. Reconcile old/new maps by exact comparison in memory.
    deadline=time.monotonic()+150;previous=None;after=None
    while time.monotonic()<deadline:
        try:s=snapshot(client,models)
        except Exception:previous=None;time.sleep(5);continue
        need(same_nonenv(before,s),'non_environment_configuration_drift')
        actual=s['config']['environmentVariables'];need(actual==old or actual==candidate,'unknown_environment_map')
        if actual==candidate and metadata_eligible(s):
            if previous is not None and same_stable_observation(previous,s):after=s;break
            previous=s
        else:previous=None
        time.sleep(5)
    need(after is not None,'environment_update_not_confirmed_no_retry')
    need(smoke(True),'environment_updated_but_guest_smoke_failed_no_oversize_rollback')
    last=snapshot(client,models);need(same_stable_observation(after,last) and same_nonenv(before,last),'final_state_drift')
    emit(result='ENVIRONMENT_ONLY_HEALTHY',actualSize=sizes(last['config']['environmentVariables']),sameRoot=True,allOtherEnvironmentValuesUnchanged=True,codeUnchanged=True,triggerUnchanged=True,allOtherConfigurationUnchanged=True,guestSmoke=True,acknowledged=ack,noOversizeRollback=True)
if __name__=='__main__':
    logging.disable(logging.CRITICAL);p=argparse.ArgumentParser();p.add_argument('--mode',choices=('sdk-only','release'),required=True);a=p.parse_args()
    try:run(a.mode)
    except Exception as e:emit(result='HOLD',reason=str(e) if isinstance(e,Hold) else 'unconfirmed_control_plane_or_preflight',noAutomaticRetry=True,noOversizeRollback=True);sys.exit(1)
