"""Ordinary deploy gate: read one existing FC3 function, never output environment values."""
import json, os, re, sys

DEFAULTS = {
    'GITHUB_API_BASE': 'https://api.github.com/repos/AmbitionC/front-end-journey-resource',
    'GITHUB_RAW_BASE': 'https://raw.githubusercontent.com/AmbitionC/front-end-journey-resource/master',
    'OSS_BUCKET': 'font-end-journey-resources', 'OSS_REGION': 'oss-cn-hangzhou',
    'INVEST_DB_NAME': 'invest', 'POS_ALERT_ISSUE': '285', 'POS_REVIEW_ISSUE': '286',
    'MEMBERSHIP_FREE': 'true', 'HEALTH_DB_NAME': 'health',
    'ALIPAY_RETURN_URL': 'https://www.agent-journey.cn/developer',
}
EMPTY_OPTIONAL = set('ALIPAY_GATEWAY DM_SMTP_HOST EMBEDDING_API_KEY HEALTH_VISION_API_KEY HEALTH_VISION_BASE_URL HEALTH_VISION_MODEL INVEST_ADMIN_PHONE PAY_NOTIFY_EMAIL PAY_NOTIFY_SMS_SIGN PAY_NOTIFY_SMS_TEMPLATE POS_ALERT_MENTION PROJECT_TRIAL_TOKEN_DAILY'.split())
PROTECTED = dict.fromkeys('COACH_AGENTIC_ENABLED ENTITLEMENT_ENABLED MISSION_ENABLED REVIEW_ENABLED PLAN_ENABLED PLAN_AI_ENABLED COHORT_ENABLED EMBEDDING_ENABLED'.split(), 'true')
PROTECTED['NODE_ENV']='production'
GENERATED=set('CODE_RUNNER_URL CODE_RUNNER_TOKEN ALGO_JUDGE_URL ALGO_JUDGE_TOKEN PROJECT_TRIAL_URL PROJECT_TRIAL_TICKET_SECRET'.split())

def check(ok):
    if not ok: raise ValueError('Main FC live configuration guard refused')

def validate_live(plan, live, env, before=False):
    check(isinstance(live, dict) and all(isinstance(k,str) and isinstance(v,str) for k,v in live.items()))
    check(set(plan)=={'raw','json','count','omitted','keys'})
    keys, omitted = set(plan['keys']), set(plan['omitted'])
    check(len(keys)==plan['count']==len(plan['keys']) and len(omitted)==len(plan['omitted']) and not keys&omitted)
    check(0<plan['raw']<=4096 and 0<plan['json']<=4096)
    check(omitted <= set(DEFAULTS)|EMPTY_OPTIONAL and set(DEFAULTS)|EMPTY_OPTIONAL <= keys|omitted)
    check(set(PROTECTED)|{'RESUME_KEY','ALIPAY_NOTIFY_URL'} <= keys and set(live) <= keys|omitted)
    # Ordinary future deploy is never the activation path; preserve the exact same historical root.
    check(bool(env.get('RESUME_KEY')) and live.get('RESUME_KEY')==env['RESUME_KEY'])
    check(bool(env.get('ALIPAY_NOTIFY_URL')) and live.get('ALIPAY_NOTIFY_URL')==env['ALIPAY_NOTIFY_URL'])
    check(all(live.get(k)==v for k,v in PROTECTED.items()))
    for k in omitted:
        if k in DEFAULTS: check(k not in live or live[k]==DEFAULTS[k])
        else: check(k not in live or live[k]=='') # exact 12 proven empty/absence-equivalent; retain every nonempty override
    for k in DEFAULTS:
        if k not in omitted and k in live and live[k]!=DEFAULTS[k]:
            check(k in ('HEALTH_DB_NAME','ALIPAY_RETURN_URL') and live[k]==env.get(k))
    raw,json_bytes=plan['raw'],plan['json']
    if before:
        # Generated runner URLs/tokens arrive after their existing auxiliary deploys.
        # Account for the currently deployed values now, without reading them out.
        for k in GENERATED:
            if k in keys and k in live and not env.get(k):
                raw+=len(live[k].encode('utf8'))
                json_bytes+=len(json.dumps(live[k],ensure_ascii=False).encode('utf8'))-2
        check(raw<=4096 and json_bytes<=4096)
    return {'liveKeyCount':len(live),'plannedKeyCount':len(keys),'plannedRaw':raw,'plannedJson':json_bytes,'checkedOmissions':len(omitted),'sameRoot':True,'samePaymentCallback':True,'sameSwitches':True}

def get_live():
    from alibabacloud_fc20230330.client import Client
    from alibabacloud_fc20230330 import models
    from darabonba.policy.retry import RetryOptions
    from alibabacloud_tea_openapi.models import Config
    account=os.environ['FC_ACCOUNT_ID']
    check(bool(re.fullmatch(r'\d{10,24}',account)))
    retry=RetryOptions({'retryable':False,'maxAttempts':1})
    check(retry.retryable is False and retry.max_attempts==1)
    client=Client(Config(access_key_id=os.environ['FC_AK_ID'],access_key_secret=os.environ['FC_AK_SECRET'],endpoint=f'{account}.cn-hangzhou.fc.aliyuncs.com',protocol='HTTPS',retry_options=retry,connect_timeout=10000,read_timeout=30000))
    req=models.GetFunctionRequest(qualifier='LATEST')
    # Read only. No deployment call, no retry or logging of SDK errors.
    f=client.get_function('fe-journey-main',req).body
    check(f.function_name=='fe-journey-main')
    return f.environment_variables or {}

if __name__=='__main__':
    try:
        check(len(sys.argv)==2 and sys.argv[1] in ('--before','--final'))
        plan=json.loads(sys.stdin.read(16385)); check(isinstance(plan,dict))
        print(json.dumps(validate_live(plan,get_live(),os.environ,sys.argv[1]=='--before'),sort_keys=True))
    except Exception:
        print('Main FC live configuration guard refused; no main deployment',file=sys.stderr)
        sys.exit(1)
