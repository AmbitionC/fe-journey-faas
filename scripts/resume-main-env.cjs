/* Main FC deployment only: preserve explicit non-default overrides; never write secret values to a file/log. */
const fs = require('node:fs');
const LIMIT = 4096;
const DEFAULTS = Object.freeze({
  GITHUB_API_BASE: 'https://api.github.com/repos/AmbitionC/front-end-journey-resource',
  GITHUB_RAW_BASE: 'https://raw.githubusercontent.com/AmbitionC/front-end-journey-resource/master',
  OSS_BUCKET: 'font-end-journey-resources', OSS_REGION: 'oss-cn-hangzhou',
  INVEST_DB_NAME: 'invest', POS_ALERT_ISSUE: '285', POS_REVIEW_ISSUE: '286',
  MEMBERSHIP_FREE: 'true', HEALTH_DB_NAME: 'health',
  ALIPAY_RETURN_URL: 'https://www.agent-journey.cn/developer',
});
// These 12 keys were absent from the actual production map, and each current
// consumer treats the empty string exactly as absent. Any nonempty override is retained.
const EMPTY_OPTIONAL = Object.freeze(['ALIPAY_GATEWAY','DM_SMTP_HOST','EMBEDDING_API_KEY',
  'HEALTH_VISION_API_KEY','HEALTH_VISION_BASE_URL','HEALTH_VISION_MODEL','INVEST_ADMIN_PHONE',
  'PAY_NOTIFY_EMAIL','PAY_NOTIFY_SMS_SIGN','PAY_NOTIFY_SMS_TEMPLATE','POS_ALERT_MENTION','PROJECT_TRIAL_TOKEN_DAILY']);
function check(ok) { if (!ok) throw new Error('Main FC environment plan rejected'); }
function parseValue(text, env) {
  const ref = /^\$\{env\('([A-Z0-9_]+)'(?:, '([^']*)')?\)\}$/.exec(text);
  if (ref) {
    const v = env[ref[1]];
    check(v !== undefined || ref[2] !== undefined);
    return v === undefined ? ref[2] : v;
  }
  if (/^'[^']*'$/.test(text)) return text.slice(1, -1);
  check(/^[A-Za-z0-9_:/.-]+$/.test(text));
  return text;
}
function planMainEnvironment(source, env) {
  const root = env.RESUME_KEY;
  check(typeof root === 'string' && Buffer.from(root,'base64').length===32 && Buffer.from(root,'base64').toString('base64')===root);
  check(!Object.entries(env).some(([k,v]) => k !== 'RESUME_KEY' && v === root));
  const lines = source.split('\n');
  const resources = lines.indexOf('  fcJourneyMain:');
  check(resources >= 0 && lines.lastIndexOf('  fcJourneyMain:')===resources);
  const next = lines.findIndex((l,i)=>i>resources && /^  [A-Za-z][A-Za-z0-9_]*:$/.test(l));
  const end = next < 0 ? lines.length : next;
  const header = lines.findIndex((l,i)=>i>resources && i<end && l==='      environmentVariables:');
  check(header>resources);
  let stop=header+1;
  while(stop<end && (!lines[stop].trim() || /^        (?:#|[A-Z0-9_]+:)/.test(lines[stop]))) stop++;
  const seen = new Set(), values={}, omitted=[];
  const kept=[];
  for(const line of lines.slice(header+1,stop)) {
    if (!line.trim() || /^        #/.test(line)) { kept.push(line); continue; }
    const m=/^        ([A-Z0-9_]+): (.+)$/.exec(line);
    check(m && !seen.has(m[1]) && m[1]!=='RESUME_KEY');
    const [,key,text]=m; seen.add(key);
    const value=parseValue(text,env);
    check(typeof value==='string');
    if ((Object.hasOwn(DEFAULTS,key) && value===DEFAULTS[key]) ||
        (EMPTY_OPTIONAL.includes(key) && value==='')) { omitted.push(key); continue; }
    values[key]=value; kept.push(line);
  }
  check([...Object.keys(DEFAULTS),...EMPTY_OPTIONAL].every(k=>seen.has(k)) && seen.has('ALIPAY_NOTIFY_URL') && seen.has('NODE_ENV'));
  values.RESUME_KEY=root;
  const raw=Object.entries(values).reduce((n,[k,v])=>n+Buffer.byteLength(k)+Buffer.byteLength(v),0);
  const json=Buffer.byteLength(JSON.stringify(values));
  check(raw<=LIMIT && json<=LIMIT);
  // Keep references, not resolved values; Serverless Devs receives the secret only in the deploy process environment.
  kept.push("        RESUME_KEY: ${env('RESUME_KEY')}");
  return { text:[...lines.slice(0,header+1),...kept,...lines.slice(stop)].join('\n'), raw, json, count:Object.keys(values).length, omitted, keys:Object.keys(values) };
}
if(require.main===module) {
  try {
    check(process.argv.length===3 && ['--check','--prepare'].includes(process.argv[2]));
    const result=planMainEnvironment(fs.readFileSync('s.yaml','utf8'),process.env);
    // Only a generated runner-local template. Never place actual secret bytes in it.
    if(process.argv[2]==='--prepare') fs.writeFileSync('s.yaml',result.text,{mode:0o600});
    // Pipe aggregate/key names only to the live-check script. No env values.
    console.log(JSON.stringify({raw:result.raw,json:result.json,count:result.count,omitted:result.omitted,keys:result.keys}));
  } catch { console.error('Main FC environment preflight refused; no deployment'); process.exitCode=1; }
}
module.exports={planMainEnvironment,DEFAULTS,EMPTY_OPTIONAL};
