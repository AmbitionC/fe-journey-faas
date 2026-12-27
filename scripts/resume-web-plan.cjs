'use strict';

// Offline only. The coordinator must independently verify the evidence,
// including object privacy, digest readback and exclusive change window.
// A plan cannot authorize a deployment, acquire a lock or perform a CAS.
const region = 'cn-hangzhou';
const functionName = 'fe-journey-main';
const base = '4cd32323735679d36cafed1daef8b1251b7997e4';
// Qualifier 2 cannot reconstruct removed defaults. Only the initial
// code-only bridge has this rollback target. Re-pin before later stages.
const bridge = 'c0e46562feef0610b8a64c3b5cd04c1c8f6250f5';
const baseline = Object.freeze({
  // Immutable qualifier 2, preflight 51984702310. Re-pin on any drift.
  crc: '4032458804171525261',
  bytes: 114831242,
  sha256: 'a7bd4c4584ada84910a585f8f3a8f4b64b6c0d5585d2ab9bb99577968603649b',
});
const hold = Object.freeze({ state: 'HOLD' });

function same(a, b) {
  return a?.crc === b.crc && a.bytes === b.bytes && a.sha256 === b.sha256;
}

function plan(input) {
  const { next, phase, stage, live } = input || {};
  if (
    !stage ||
    !next ||
    input.region !== region ||
    input.functionName !== functionName ||
    input.traffic !== 'LATEST' ||
    input.base !== base ||
    input.legacyEnvironmentIntact !== true ||
    input.release !== bridge ||
    input.ciHead !== input.release ||
    input.rootWindowExclusive !== true ||
    input.defaultDeployBlocked !== true ||
    input.deployQueueEmpty !== true ||
    input.linuxBuildVerified !== true ||
    input.configAndTriggersUnchanged !== true ||
    !same(input.old, baseline) ||
    !Number.isSafeInteger(next.bytes) ||
    next.bytes <= 0 ||
    next.bytes > 500000000 ||
    typeof next.crc !== 'string' ||
    !/^[1-9][0-9]{0,19}$/.test(next.crc) ||
    BigInt(next.crc) > 18446744073709551615n ||
    next.crc === baseline.crc ||
    typeof next.sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(next.sha256) ||
    next.sha256 === baseline.sha256 ||
    stage.region !== region ||
    stage.privateOnly !== true ||
    stage.temporaryCodeOnly !== true ||
    stage.cleanupVerified !== true ||
    typeof stage.bucket !== 'string' ||
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(stage.bucket) ||
    !Array.isArray(stage.verified) ||
    ![baseline.sha256, next.sha256].every(sha => stage.verified.includes(sha))
  )
    return hold;

  const old = same(live, baseline);
  if (phase === 'prepare') {
    if (!old) return hold;
  } else if (phase === 'readback' || phase === 'smoke-failed') {
    if (old) return { state: 'BASELINE_UNCHANGED' };
    if (!same(live, next)) return hold;
    if (phase === 'readback') return { state: 'VERIFY_SMOKE' };
  } else return hold;

  const zip = old ? next : baseline;
  return {
    state: old ? 'OFFLINE_CANDIDATE' : 'OFFLINE_RESTORE',
    region,
    functionName,
    body: {
      code: {
        checksum: zip.crc,
        ossBucketName: stage.bucket,
        ossObjectName: 'fc-staging/' + zip.sha256 + '.zip',
      },
    },
  };
}

module.exports = { baseline, plan };
