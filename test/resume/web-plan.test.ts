import { strict as assert } from 'assert';
import { readFileSync } from 'fs';

describe('offline Web-only ZIP plan (no credentials or cloud client)', () => {
  const file = './scripts/resume-web-plan.cjs';
  const load = () => require('../../scripts/resume-web-plan.cjs');
  function fixture() {
    const { baseline } = load();
    const zip = {
      crc: '11122233344455566677',
      bytes: 115000000,
      sha256: 'b'.repeat(64),
    };
    return {
      region: 'cn-hangzhou',
      functionName: 'fe-journey-main',
      traffic: 'LATEST',
      base: '4cd32323735679d36cafed1daef8b1251b7997e4',
      legacyEnvironmentIntact: true,
      release: 'c0e46562feef0610b8a64c3b5cd04c1c8f6250f5',
      ciHead: 'c0e46562feef0610b8a64c3b5cd04c1c8f6250f5',
      old: { ...baseline },
      next: zip,
      live: { ...baseline },
      stage: {
        bucket: 'synthetic-private-test-only',
        region: 'cn-hangzhou',
        privateOnly: true,
        temporaryCodeOnly: true,
        cleanupVerified: true,
        verified: [baseline.sha256, zip.sha256],
      },
      rootWindowExclusive: true,
      defaultDeployBlocked: true,
      deployQueueEmpty: true,
      linuxBuildVerified: true,
      configAndTriggersUnchanged: true,
      phase: 'prepare',
    };
  }
  it('does not import any network or credential provider', () => {
    const src = readFileSync(file, 'utf8');
    assert(!/\brequire\s*\(|process\.env|fetch\(|\.updateFunction\b/.test(src));
  });
  it('specifies only the Web target and three code fields, preserving CRC as a string', () => {
    const x = fixture();
    const p = load().plan(x);
    assert.equal(p.functionName, 'fe-journey-main');
    assert.equal(p.region, 'cn-hangzhou');
    assert.equal(p.state, 'OFFLINE_CANDIDATE');
    assert.deepEqual(p.body, {
      code: {
        checksum: x.next.crc,
        ossBucketName: x.stage.bucket,
        ossObjectName: 'fc-staging/' + x.next.sha256 + '.zip',
      },
    });
    assert(!JSON.stringify(p).includes('zipFile'));
  });
  it('holds for missing evidence, concurrent deployment, branch drift, copied staging or other products', () => {
    const x = fixture();
    for (const patch of [
      { region: 'cn-beijing' },
      { functionName: 'any-other' },
      { traffic: '2' },
      { base: 'c'.repeat(40) },
      { release: x.base },
      { ciHead: 'f'.repeat(40) },
      { rootWindowExclusive: false },
      { defaultDeployBlocked: false },
      { deployQueueEmpty: false },
      { linuxBuildVerified: false },
      { configAndTriggersUnchanged: false },
      { old: { ...x.old, bytes: x.old.bytes + 1 } },
      { old: { ...x.old, sha256: 'd'.repeat(64) } },
      { next: { ...x.next, crc: Number(x.next.crc) } },
      { next: { ...x.next, crc: '18446744073709551616' } },
      { next: { ...x.next, bytes: 0 } },
      { next: x.old },
      { live: x.next },
      { stage: undefined },
      { stage: { ...x.stage, privateOnly: false } },
      { stage: { ...x.stage, region: 'cn-beijing' } },
      { stage: { ...x.stage, temporaryCodeOnly: false } },
      { stage: { ...x.stage, bucket: 'https://invalid/?private' } },
      { stage: { ...x.stage, cleanupVerified: false } },
      { stage: { ...x.stage, verified: [x.next.sha256] } },
      { phase: 'retry' },
      { phase: 'smoke-failed', live: { ...x.next, sha256: 'c'.repeat(64) } },
    ])
      assert.deepEqual(load().plan({ ...x, ...patch }), { state: 'HOLD' });
  });
  it('never skips the bridge or restores v2 after the Web configuration changes', () => {
    const x = fixture();
    const { plan } = load();
    const other = 'b'.repeat(40);
    assert.deepEqual(plan({ ...x, release: other, ciHead: other }), {
      state: 'HOLD',
    });
    for (const legacyEnvironmentIntact of [undefined, false]) {
      assert.deepEqual(plan({ ...x, legacyEnvironmentIntact }), {
        state: 'HOLD',
      });
      assert.deepEqual(
        plan({
          ...x,
          legacyEnvironmentIntact,
          phase: 'smoke-failed',
          live: x.next,
        }),
        { state: 'HOLD' }
      );
    }
  });
  it('never retries an unknown write and only proposes rollback for the measured failed candidate', () => {
    const x = fixture();
    const { plan } = load();
    assert.deepEqual(plan({ ...x, phase: 'readback' }), {
      state: 'BASELINE_UNCHANGED',
    });
    assert.deepEqual(plan({ ...x, phase: 'smoke-failed' }), {
      state: 'BASELINE_UNCHANGED',
    });
    assert.deepEqual(plan({ ...x, phase: 'readback', live: x.next }), {
      state: 'VERIFY_SMOKE',
    });
    for (const live of [null, {}, { ...x.next, crc: '1' }])
      assert.deepEqual(plan({ ...x, phase: 'readback', live }), {
        state: 'HOLD',
      });
    const back = plan({ ...x, phase: 'smoke-failed', live: x.next });
    assert.equal(back.state, 'OFFLINE_RESTORE');
    assert.deepEqual(back.body, {
      code: {
        checksum: '4032458804171525261',
        ossBucketName: x.stage.bucket,
        ossObjectName:
          'fc-staging/a7bd4c4584ada84910a585f8f3a8f4b64b6c0d5585d2ab9bb99577968603649b.zip',
      },
    });
  });
});
