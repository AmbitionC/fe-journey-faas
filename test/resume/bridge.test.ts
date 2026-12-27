import { strict as assert } from 'assert';
import { readFileSync } from 'fs';
import { runInNewContext } from 'vm';

const names = [
  'COACH_AGENTIC_ENABLED',
  'COHORT_ENABLED',
  'EMBEDDING_ENABLED',
  'ENTITLEMENT_ENABLED',
  'GITHUB_API_BASE',
  'GITHUB_RAW_BASE',
  'INVEST_DB_NAME',
  'MEMBERSHIP_FREE',
  'MISSION_ENABLED',
  'OSS_BUCKET',
  'OSS_REGION',
  'PLAN_AI_ENABLED',
  'PLAN_ENABLED',
  'POS_ALERT_ISSUE',
  'POS_REVIEW_ISSUE',
  'REVIEW_ENABLED',
];
const entry = readFileSync('server.js', 'utf8');
const web = readFileSync('s.yaml', 'utf8')
  .split('\n  fcJourneyMain:')[1]
  .split(/\n  \w+:\s*\n/)[0];
const fixed: Record<string, string> = {};
for (const name of names) {
  const line = web
    .split('\n')
    .find(x => x.startsWith('        ' + name + ': '));
  const value = line
    ?.split(': ')
    .slice(1)
    .join(': ')
    .trim()
    .replace(/^'|'$/g, '');
  assert(value && !value.includes('$'));
  fixed[name] = value;
}
function first(initial: Record<string, string>) {
  const env = { ...initial };
  const stop = new Error('first import');
  assert.throws(
    () =>
      runInNewContext(entry, {
        process: { env },
        require: () => {
          throw stop;
        },
      }),
    e => e === stop
  );
  return env;
}

describe('shared Web private OSS does not inject compatibility defaults', () => {
  it('preserves absent site configuration and explicit production values before the first import', () => {
    const keep = {
      NODE_ENV: 'production',
      MEMBERSHIP_FREE_FORCE: 'false',
      OTHER: 'untouched',
    };
    assert.deepEqual(first(keep), keep);
    assert.deepEqual(first({ ...keep, ...fixed }), { ...keep, ...fixed });
  });
  it('preserves overrides and explicit empty strings, including mixed partial removal', () => {
    for (const value of ['override', '', 'false', '0']) {
      for (const name of names) {
        const e = { NODE_ENV: 'production', [name]: value };
        assert.deepEqual(first(e), e);
      }
    }
  });
  it('does not supply NODE_ENV or inject anything outside production', () => {
    assert.deepEqual(first({}), {});
    for (const NODE_ENV of [
      'development',
      'test',
      'unittest',
      'local',
      'staging',
      '',
      'Production',
    ]) {
      const e = { NODE_ENV, REVIEW_ENABLED: '', OSS_REGION: 'test' };
      assert.deepEqual(first(e), e);
    }
  });
});
