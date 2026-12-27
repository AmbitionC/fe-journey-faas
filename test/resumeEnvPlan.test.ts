import { strict as assert } from 'assert';
import { readFileSync } from 'fs';
import { randomBytes } from 'crypto';
const { planMainEnvironment, DEFAULTS, EMPTY_OPTIONAL } = require('../scripts/resume-main-env.cjs');
const source = readFileSync('s.yaml','utf8');
const env = () => {
  const e: Record<string,string> = {};
  const block = source.split('  fcJourneyMain:')[1].split(/\n  [A-Za-z][A-Za-z0-9_]*:\n/)[0];
  for (const m of block.matchAll(/\$\{env\('([A-Z0-9_]+)'(?:, '([^']*)')?\)\}/g)) e[m[1]]=m[2]||'synthetic';
  e.ALIPAY_RETURN_URL=DEFAULTS.ALIPAY_RETURN_URL;
  e.ALIPAY_NOTIFY_URL='https://fixture.invalid/mcp/pay/alipay/notify';
  e.RESUME_KEY=randomBytes(32).toString('base64');
  return e;
};
describe('future ordinary main FC deployment environment',()=>{
  it('omits exact ten defaults, never materializes secrets or changes the other resource blocks',()=>{
    const e=env(), result=planMainEnvironment(source,e);
    assert.deepEqual([...result.omitted].sort(),Object.keys(DEFAULTS).sort());
    const blank={...e};
    for(const k of EMPTY_OPTIONAL) blank[k]='';
    blank.LIVE_WATCH_MENTION=''; // POS_ALERT_MENTION uses this workflow input
    const sparse=planMainEnvironment(source,blank);
    assert.deepEqual([...sparse.omitted].sort(),[...Object.keys(DEFAULTS),...EMPTY_OPTIONAL].sort());
    assert(sparse.json<result.json);
    blank.EMBEDDING_API_KEY='synthetic-override';
    assert(!planMainEnvironment(source,blank).omitted.includes('EMBEDDING_API_KEY'));
    assert(result.raw<=4096 && result.json<=4096);
    assert(!result.text.includes(e.RESUME_KEY));
    assert(result.text.includes("RESUME_KEY: ${env('RESUME_KEY')}"));
    assert(result.text.includes("ALIPAY_NOTIFY_URL: ${env('ALIPAY_NOTIFY_URL', '')}"));
    for(const key of ['COACH_AGENTIC_ENABLED','ENTITLEMENT_ENABLED','MISSION_ENABLED','REVIEW_ENABLED','PLAN_ENABLED','PLAN_AI_ENABLED','COHORT_ENABLED','EMBEDDING_ENABLED','NODE_ENV']) assert(result.text.includes(key+':'));
    const tail=(s:string)=>s.split(/\n  [A-Za-z][A-Za-z0-9_]*:\n/).slice(2).join('\n');
    assert.equal(tail(result.text),tail(source));
  });
  it('keeps non-default dynamic URL and health DB, rejects absent/reused root, unknown map and overflow',()=>{
    const e=env();e.HEALTH_DB_NAME='fixture_health'; e.ALIPAY_RETURN_URL='https://fixture.invalid/return';
    const r=planMainEnvironment(source,e);
    assert(!r.omitted.includes('HEALTH_DB_NAME')&&!r.omitted.includes('ALIPAY_RETURN_URL'));
    assert.throws(()=>planMainEnvironment(source,{...e,RESUME_KEY:''}));
    assert.throws(()=>planMainEnvironment(source,{...e,DB_PASS:e.RESUME_KEY}));
    assert.throws(()=>planMainEnvironment(source,{...e,DB_PASS:'x'.repeat(5000)}));
    assert.throws(()=>planMainEnvironment(source.replace('        OSS_REGION: oss-cn-hangzhou','        OSS_REGION: [unknown]'),e));
  });
});
