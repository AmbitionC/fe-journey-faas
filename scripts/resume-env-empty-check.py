"""Read only current FC environment metadata. Never print actual values."""
import json,logging,os,re,sys
from alibabacloud_fc20230330.client import Client
from alibabacloud_fc20230330 import models
from alibabacloud_tea_openapi.models import Config
from darabonba.policy.retry import RetryOptions
DEFAULTS={'GITHUB_API_BASE':'https://api.github.com/repos/AmbitionC/front-end-journey-resource','GITHUB_RAW_BASE':'https://raw.githubusercontent.com/AmbitionC/front-end-journey-resource/master','OSS_BUCKET':'font-end-journey-resources','OSS_REGION':'oss-cn-hangzhou','INVEST_DB_NAME':'invest','POS_ALERT_ISSUE':'285','POS_REVIEW_ISSUE':'286','MEMBERSHIP_FREE':'true','HEALTH_DB_NAME':'health','ALIPAY_RETURN_URL':'https://www.agent-journey.cn/developer'}
EMPTY=set('ALIPAY_GATEWAY DM_SMTP_HOST EMBEDDING_API_KEY HEALTH_VISION_API_KEY HEALTH_VISION_BASE_URL HEALTH_VISION_MODEL INVEST_ADMIN_PHONE PAY_NOTIFY_EMAIL PAY_NOTIFY_SMS_SIGN PAY_NOTIFY_SMS_TEMPLATE POS_ALERT_MENTION PROJECT_TRIAL_TOKEN_DAILY'.split())
def need(ok):
    if not ok: raise ValueError('current metadata unconfirmed')
def sizes(m):return {'count':len(m),'raw':sum(len(k.encode())+len(v.encode()) for k,v in m.items()),'json':len(json.dumps(m,ensure_ascii=False,separators=(',',':')).encode())}
def main():
    account=os.environ['FC_ACCOUNT_ID'];need(bool(re.fullmatch(r'\d{10,24}',account)))
    retry=RetryOptions({'retryable':False,'maxAttempts':1});need(retry.retryable is False and retry.max_attempts==1)
    client=Client(Config(access_key_id=os.environ['FC_AK_ID'],access_key_secret=os.environ['FC_AK_SECRET'],endpoint=f'{account}.cn-hangzhou.fc.aliyuncs.com',protocol='HTTPS',retry_options=retry,connect_timeout=10000,read_timeout=30000))
    a=client.get_function('fe-journey-main',models.GetFunctionRequest(qualifier='LATEST')).body
    b=client.get_function('fe-journey-main',models.GetFunctionRequest()).body
    need(a.function_name==b.function_name=='fe-journey-main' and a.code_checksum==b.code_checksum and a.last_modified_time==b.last_modified_time and a.environment_variables==b.environment_variables)
    env=a.environment_variables;need(isinstance(env,dict) and all(isinstance(k,str) and isinstance(v,str) for k,v in env.items()))
    exact={k:env.get(k)==v for k,v in DEFAULTS.items()};empty={k:{'present':k in env,'exactEmpty':env.get(k)==''} for k in sorted(EMPTY)}
    removed={k for k,v in exact.items() if v}|{k for k,v in empty.items() if v['present'] and v['exactEmpty']}
    candidate={k:v for k,v in env.items() if k not in removed};candidate['RESUME_KEY']='x'*44
    eligible=len(removed)==22 and len(env)==63 and 'RESUME_KEY' not in env and sizes(candidate)['raw']<=4096 and sizes(candidate)['json']<=4096
    print(json.dumps({'defaultsExact':exact,'emptyChecks':empty,'live':sizes(env),'candidate':sizes(candidate),'all22Equivalent':len(removed)==22,'eligible':eligible,'sameMetadata':True,'rootAbsent':'RESUME_KEY' not in env,'writeOperations':0},sort_keys=True))
    need(eligible)
if __name__=='__main__':
    logging.disable(logging.CRITICAL)
    try:main()
    except Exception:print('{"state":"HOLD","writeOperations":0}');sys.exit(1)
