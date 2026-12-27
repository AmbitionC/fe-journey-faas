import 'reflect-metadata';
import { strict as assert } from 'assert';
import { createHash, randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import { Readable } from 'stream';
import * as OSS from 'ali-oss';
import {
  ACTIVE_OBJECT,
  MATERIAL_OBJECT,
  createPrivateSharedResume,
  roleOptions,
  readPrivateObject,
} from '../../src/service/resume/privateConfig';

const secret = () => randomBytes(32).toString('base64');
const env = () => ({
  NODE_ENV: 'production',
  FC_FUNC_NAME: 'fe-journey-main',
  DB_HOST: 'db.fixture.invalid',
  DB_USER: 'site_app',
  DB_PASS: secret(),
  REDIS_PASS: secret(),
  LLM_API_KEY: secret(),
});
const bytes = (v: unknown) => Buffer.from(JSON.stringify(v));
const material = () => ({
  schemaVersion: 1,
  user: 'resume_app',
  password: secret(),
  key: secret(),
});
const write = () => ({
  schemaVersion: 1,
  mode: 'write',
  dailyAttempts: 20,
  modelKey: 'sk-' + randomBytes(32).toString('hex'),
});
const read = { schemaVersion: 1, mode: 'read' };
const commitment = (m: unknown) =>
  createHash('sha256').update(bytes(m)).digest('hex');
describe('private shared config contract', () => {
  it('binds only the existing fixed private bucket and FC STS, never static OSS credentials', () => {
    assert.throws(
      () =>
        roleOptions({
          ...env(),
          OSS_ACCESS_KEY_ID: 'legacy',
          OSS_ACCESS_KEY_SECRET: 'legacy',
        }),
      /PAUSED/
    );
    const opts = roleOptions({
      ...env(),
      ALIBABA_CLOUD_ACCESS_KEY_ID: 'fixture-id',
      ALIBABA_CLOUD_ACCESS_KEY_SECRET: secret(),
      ALIBABA_CLOUD_SECURITY_TOKEN: 'fixture-token',
    });
    assert.equal(opts.bucket, 'aj-fc-private-hz-7d9c42');
    assert.equal(
      opts.endpoint,
      'https://oss-cn-hangzhou-internal.aliyuncs.com'
    );
    assert.equal(opts.stsToken, 'fixture-token');
    assert.equal(opts.secure, true);
    assert.throws(
      () =>
        roleOptions({
          ...env(),
          DEBUG: '*',
          ALIBABA_CLOUD_ACCESS_KEY_ID: 'id',
          ALIBABA_CLOUD_ACCESS_KEY_SECRET: 'secret',
          ALIBABA_CLOUD_SECURITY_TOKEN: 'token',
        }),
      /PAUSED/
    );
  });
  it('actual OSS SDK produces the fixed private HTTPS request with only fixture STS', async () => {
    const opts = roleOptions({
      ...env(),
      ALIBABA_CLOUD_ACCESS_KEY_ID: 'fixture-id',
      ALIBABA_CLOUD_ACCESS_KEY_SECRET: secret(),
      ALIBABA_CLOUD_SECURITY_TOKEN: 'fixture-token',
    });
    let seen = false;
    const client = new OSS({
      ...opts,
      urllib: {
        request: async (url: string, params: any) => {
          assert.equal(
            new URL(url).hostname,
            'aj-fc-private-hz-7d9c42.oss-cn-hangzhou-internal.aliyuncs.com'
          );
          assert.equal(new URL(url).protocol, 'https:');
          assert.equal(new URL(url).pathname, '/resume-config/active.json');
          assert.equal(params.headers['x-oss-security-token'], 'fixture-token');
          seen = true;
          return {
            status: 200,
            headers: {
              'x-oss-server-side-encryption': 'AES256',
              'content-length': '2',
            },
            res: Readable.from([Buffer.from('ok')]),
          };
        },
      },
    } as any);
    assert.equal(
      (await readPrivateObject(ACTIVE_OBJECT, client)).toString(),
      'ok'
    );
    assert(seen);
  });
  it('rejects unauthenticated requests before OSS and preserves a separate deletion throttle', async () => {
    const token = 'synthetic-session-token-12345';
    let reads = 0;
    const seen: string[] = [];
    const sessions: any = {
      get: async (k: string) =>
        k === 'token:' + token
          ? JSON.stringify({ userId: 'fixture-user' })
          : String(Math.floor(Date.now() / 1000)),
      incr: async (k: string) => {
        seen.push(k);
        return k.includes('config-delete:') ? 1 : 61;
      },
      expire: async () => true,
    };
    const m = material();
    const load = createPrivateSharedResume(
      env(),
      sessions,
      {} as any,
      async k => {
        reads++;
        return bytes(k === ACTIVE_OBJECT ? read : m);
      },
      async p => ({ vault: p.vault, report: p.report } as any),
      commitment(m)
    );
    await assert.rejects(
      () => load({ headers: {}, method: 'GET' } as any),
      /LOGIN/
    );
    assert.equal(reads, 0);
    await assert.rejects(
      () => load({ headers: { token }, method: 'GET' } as any),
      /BUSY/
    );
    assert.equal(reads, 0);
    await load({ headers: { token }, method: 'DELETE' } as any);
    assert.equal(reads, 2);
    assert(seen.some(k => k.includes('config-delete:')));
  });
  it('reads fresh mode before material and fails closed without emitting details', async () => {
    const e = env(),
      m = material(),
      calls: string[] = [];
    let active: any = write(),
      fail = false,
      opens = 0;
    const get = async (k: string) => {
      calls.push(k);
      if (fail) throw Error('fixture internal detail');
      return bytes(k === ACTIVE_OBJECT ? active : m);
    };
    const load = createPrivateSharedResume(
      e,
      {} as any,
      {} as any,
      get as any,
      async p => {
        opens++;
        return { vault: p.vault, report: p.report } as any;
      },
      commitment(m)
    );
    const first = await load();
    assert.equal(typeof first.analyze, 'function');
    assert.deepEqual(calls, [ACTIVE_OBJECT, MATERIAL_OBJECT]);
    active = read;
    const second = await load();
    assert.equal(second.analyze, null);
    assert.equal(second.vault, first.vault);
    assert.equal(opens, 1);
    fail = true;
    await assert.rejects(load, /PAUSED/);
    fail = false;
    active = { schemaVersion: 1, mode: 'paused' };
    const count = calls.length;
    await assert.rejects(load, /PAUSED/);
    assert.deepEqual(calls.slice(count), [ACTIVE_OBJECT]);
  });
  it('rejects drift or reused secrets, arbitrary fields, oversize and malformed config', async () => {
    const e = env();
    let m = material(),
      active: any = write(),
      opens = 0;
    const get = async (k: string) => bytes(k === ACTIVE_OBJECT ? active : m);
    const load = createPrivateSharedResume(
      e,
      {} as any,
      {} as any,
      get as any,
      async p => {
        opens++;
        return { vault: p.vault, report: p.report } as any;
      },
      commitment(m)
    );
    await load();
    m = { ...m, key: secret() };
    await assert.rejects(load, /PAUSED/);
    assert.equal(opens, 1);
    m = material();
    active = { ...write(), modelKey: e.LLM_API_KEY };
    const another = createPrivateSharedResume(
      e,
      {} as any,
      {} as any,
      get as any,
      async p => {
        opens++;
        return { vault: p.vault, report: p.report } as any;
      },
      commitment(m)
    );
    await assert.rejects(another, /PAUSED/);
    for (const x of [
      { ...write(), other: 'bad' },
      { ...write(), dailyAttempts: 5001 },
      { ...read, modelKey: secret() },
      { schemaVersion: 2, mode: 'write:20' },
      { ...write(), modelKey: 'x'.repeat(4100) },
    ]) {
      active = x;
      await assert.rejects(another, /PAUSED/);
    }
    assert.equal(opens, 1);
  });
  it('pins the same high-entropy raw material commitment across independent cold instances, default disabled', async () => {
    const m = material();
    const e = env();
    let current = m,
      active: any = read,
      calls = 0,
      opens = 0;
    const get = async (k: string) => {
      calls++;
      return bytes(k === ACTIVE_OBJECT ? active : current);
    };
    const open = async (p: any) => {
      opens++;
      return { report: p.report, vault: p.vault };
    };
    const make = () =>
      createPrivateSharedResume(
        e,
        {} as any,
        {} as any,
        get as any,
        open,
        commitment(m)
      );
    const off = createPrivateSharedResume(
      e,
      {} as any,
      {} as any,
      get as any,
      open
    );
    await assert.rejects(off, /PAUSED/);
    assert.equal(calls, 0);
    const a = make(),
      b = make();
    await a();
    current = { ...m, key: secret() };
    await assert.rejects(a, /PAUSED/);
    await assert.rejects(b, /PAUSED/);
    assert.equal(opens, 1);
    current = m;
    await b();
    assert.equal(opens, 2);
    active = { ...read, materialCommitment: commitment(current) };
    await assert.rejects(make(), /PAUSED/);
  });
  it('rejects each existing role/site credential even if it has a valid model-key format', async () => {
    const keys = [
      'ALIBABA_CLOUD_ACCESS_KEY_ID',
      'ALIBABA_CLOUD_ACCESS_KEY_SECRET',
      'ALIBABA_CLOUD_SECURITY_TOKEN',
      'OSS_ACCESS_KEY_ID',
      'OSS_ACCESS_KEY_SECRET',
      'DB_PASS',
      'REDIS_PASS',
      'LLM_API_KEY',
      'SYNC_SECRET',
      'HEALTH_CHAT_API_KEY',
    ];
    const e = env() as NodeJS.ProcessEnv;
    let m = material(),
      active: any = read,
      opens = 0;
    const get = async (k: string) => bytes(k === ACTIVE_OBJECT ? active : m);
    const open = async (p: any) => {
      opens++;
      return { report: p.report, vault: p.vault };
    };
    for (const k of keys) {
      const reused = 'sk-' + randomBytes(32).toString('hex');
      e[k] = reused;
      const make = () =>
        createPrivateSharedResume(
          e,
          {} as any,
          {} as any,
          get as any,
          open,
          commitment(m)
        );
      active = { ...write(), modelKey: reused };
      await assert.rejects(make(), /PAUSED/);
      active = read;
      m = { ...material(), password: reused };
      await assert.rejects(make(), /PAUSED/);
      const reusedKey = secret();
      e[k] = reusedKey;
      m = { ...material(), key: reusedKey };
      await assert.rejects(make(), /PAUSED/);
      m = material();
    }
    active = { ...write(), modelKey: 'not-a-deep-seek-key-fixture' };
    await assert.rejects(
      createPrivateSharedResume(
        e,
        {} as any,
        {} as any,
        get as any,
        open,
        commitment(m)
      ),
      /PAUSED/
    );
    assert.equal(opens, 0);
  });
  it('enforces exact allowed key, TLS role options, response SSE and bounded bytes', async () => {
    const chunks = async function* () {
      yield Buffer.from('ok');
    };
    const good = async () => ({
      res: {
        status: 200,
        headers: {
          'x-oss-server-side-encryption': 'AES256',
          'content-length': '2',
        },
      },
      stream: { [Symbol.asyncIterator]: chunks, destroy() {} },
    });
    assert.equal(
      (
        await readPrivateObject(ACTIVE_OBJECT, { getStream: good } as any)
      ).toString(),
      'ok'
    );
    await assert.rejects(
      () =>
        readPrivateObject(
          'fc-staging/other' as any,
          { getStream: good } as any
        ),
      /PAUSED/
    );
    for (const res of [
      { status: 200, headers: { 'content-length': '2' } },
      {
        status: 302,
        headers: {
          'x-oss-server-side-encryption': 'AES256',
          'content-length': '2',
        },
      },
      {
        status: 200,
        headers: {
          'x-oss-server-side-encryption': 'AES256',
          'content-length': '5000',
        },
      },
    ]) {
      await assert.rejects(
        () =>
          readPrivateObject(ACTIVE_OBJECT, {
            getStream: async () => ({ res, stream: { destroy() {} } }),
          } as any),
        /PAUSED/
      );
    }
    assert(
      readFileSync('server.js', 'utf8').includes('createPrivateSharedResume')
    );
    assert(
      !readFileSync('server.js', 'utf8').includes(
        'createSharedResume(process.env'
      )
    );
  });
});
