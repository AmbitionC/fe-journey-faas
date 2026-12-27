import 'reflect-metadata';
import { strict as assert } from 'assert';
import { randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import { requireOwner } from '../../src/service/resume/auth';
import {
  createResumePool,
  prepareResume,
  openResume,
  resumeRuntime,
} from '../../src/service/resume/runtime';

const secret = () => randomBytes(32).toString('base64');
function fixture(mode = 'write'): NodeJS.ProcessEnv {
  return {
    RESUME_MODE: mode,
    RESUME_DB_HOST: 'report.fixture.invalid',
    RESUME_DB_USER: 'report_only',
    RESUME_DB_PASS: secret(),
    RESUME_MEMBER_DB_HOST: 'legacy.fixture.invalid',
    RESUME_MEMBER_DB_USER: 'membership_reader',
    RESUME_MEMBER_DB_PASS: secret(),
    RESUME_SESSION_HOST: 'sessions.fixture.invalid',
    RESUME_SESSION_USER: 'session_reader',
    RESUME_SESSION_PASS: secret(),
    RESUME_REPORT_KEY: secret(),
    RESUME_MAX_ATTEMPTS: '8',
    RESUME_DEEPSEEK_API_KEY: secret(),
  };
}
const rejected = (e: any) => e?.code === 'UNAVAILABLE';
describe('isolated resume release contract', () => {
  it('keeps both sets of credentials out of the shared Web deployment template', () => {
    for (const file of ['.github/workflows/deploy.yml', 's.yaml'])
      assert(!/RESUME_(?:DB|MEMBER_DB|SESSION|REPORT_KEY|DEEPSEEK_API_KEY)|RSM_/.test(readFileSync(file, 'utf8')));
    const entry = readFileSync('server.js', 'utf8');
    assert(
      entry.includes(
        'createSharedResume(process.env, redisService, entitlementService)'
      )
    );
    assert(!entry.includes('resumeRuntime(process.env'));
  });

  it('stays closed without explicit dedicated configuration', async () => {
    await assert.rejects(() => resumeRuntime(), /PAUSED/);
    for (const mode of ['', 'off', 'WRITE']) {
      const env = {
        get RESUME_REPORT_KEY(): string {
          throw Error('unexpected secret access');
        },
        RESUME_MODE: mode,
      };
      await assert.rejects(() => resumeRuntime(env), /PAUSED/);
    }
  });

  it('rejects the old shared host even with a scoped login', () => {
    assert.throws(
      () =>
        createResumePool({
          DB_HOST: 'shared.fixture.invalid',
          RESUME_DB_USER: 'report_only',
          RESUME_DB_PASS: secret(),
        }),
      rejected
    );
  });

  it('builds separate TLS pools and a bounded ACL client without any I/O', () => {
    const env = fixture();
    for (const key of [
      'DB_HOST',
      'DB_USER',
      'DB_PASS',
      'LLM_API_KEY',
      'REDIS_PASSWORD',
    ])
      Object.defineProperty(env, key, {
        get: () => {
          throw Error('shared');
        },
      });
    const p = prepareResume(env);
    for (const [db, name, host, entities] of [
      [p.report, 'resume_private', env.RESUME_DB_HOST, 0],
      [p.reader, 'fe-journey', env.RESUME_MEMBER_DB_HOST, 1],
    ] as const) {
      const opts: any = db.options;
      assert.equal(opts.host, host);
      assert.equal(opts.database, name);
      assert.equal(opts.entities.length, entities);
      assert(
        !db.isInitialized &&
          opts.logging === false &&
          !opts.synchronize &&
          !opts.migrationsRun
      );
      assert(opts.ssl.rejectUnauthorized && opts.ssl.verifyIdentity);
      assert(opts.extra.connectionLimit <= 3 && opts.extra.queueLimit <= 10);
    }
    assert(
      p.report.options.type === 'mysql' && p.reader.options.type === 'mysql'
    );
    assert.notEqual(p.report.options.username, p.reader.options.username);
    const o = p.sessions.options;
    assert(
      o.tls.rejectUnauthorized && o.tls.servername === env.RESUME_SESSION_HOST
    );
    assert(
      o.lazyConnect &&
        !o.enableReadyCheck &&
        !o.enableOfflineQueue &&
        !o.autoResendUnfulfilledCommands
    );
    assert.equal(p.sessions.status, 'wait');
    assert.equal(p.limits.dailyAttempts, 8);
    assert.equal(typeof p.analyze, 'function');
    assert(p.environmentBytes > 0 && p.environmentBytes <= 4096);
    p.sessions.disconnect();
  });

  it('allows explicitly shared existing report tables with separate scoped identities', () => {
    const env: NodeJS.ProcessEnv = {
      ...fixture(),
      RESUME_DB_SCHEMA: 'fe-journey',
      RESUME_DB_HOST: 'legacy.fixture.invalid',
    };
    const p = prepareResume(env);
    assert(
      p.report.options.type === 'mysql' && p.reader.options.type === 'mysql'
    );
    assert.equal(p.report.options.database, 'fe-journey');
    assert.equal(p.reader.options.database, 'fe-journey');
    assert.equal(p.report.options.host, p.reader.options.host);
    assert.notEqual(p.report.options.username, p.reader.options.username);
    assert.notEqual(p.report.options.password, p.reader.options.password);
    p.sessions.disconnect();
    for (const patch of [
      { RESUME_DB_SCHEMA: undefined },
      { RESUME_DB_SCHEMA: 'mysql' },
      { RESUME_DB_USER: env.RESUME_MEMBER_DB_USER },
      { RESUME_DB_PASS: env.RESUME_MEMBER_DB_PASS },
    ])
      assert.throws(() => prepareResume({ ...env, ...patch }), rejected);
  });

  it('requires a distinct scoped identity for each purpose and a bounded write budget', () => {
    const e = fixture();
    for (const k of Object.keys(e).filter(k => k !== 'RESUME_MODE')) {
      assert.throws(() => prepareResume({ ...e, [k]: undefined }), rejected);
    }
    for (const patch of [
      { RESUME_DB_HOST: e.RESUME_MEMBER_DB_HOST.toUpperCase() },
      { RESUME_MEMBER_DB_HOST: e.RESUME_DB_HOST + '.' },
      { RESUME_DB_HOST: 'mysql://user@other-host' },
      { RESUME_SESSION_HOST: '127.0.0.1' },
      { RESUME_MEMBER_DB_USER: e.RESUME_DB_USER },
      { RESUME_SESSION_USER: 'default' },
      { RESUME_DB_USER: 'root' },
      { RESUME_SESSION_PASS: e.RESUME_MEMBER_DB_PASS },
      { RESUME_REPORT_KEY: e.RESUME_DB_PASS },
      { RESUME_DEEPSEEK_API_KEY: e.RESUME_REPORT_KEY },
      { RESUME_REPORT_KEY: 'bad' },
      { RESUME_DEEPSEEK_API_KEY: 'not a key' },
      { RESUME_MAX_ATTEMPTS: '0' },
      { RESUME_MAX_ATTEMPTS: '5001' },
      { RESUME_FREE_DAILY: '-1' },
      { RESUME_MEMBER_DAILY: '1.5' },
      { RESUME_DB_PASS: '密'.repeat(1400) },
    ])
      assert.throws(() => prepareResume({ ...e, ...patch }), rejected);
  });

  it('keeps history and deletion independent of the model secret and quota', () => {
    const env = fixture('read');
    for (const key of ['RESUME_DEEPSEEK_API_KEY', 'RESUME_MAX_ATTEMPTS'])
      Object.defineProperty(env, key, {
        get: () => {
          throw Error('write-only');
        },
      });
    const p = prepareResume(env);
    assert.equal(p.analyze, null);
    p.sessions.disconnect();
  });

  it('closes previously opened resources and masks connection failure', async () => {
    const p = prepareResume(fixture());
    let closed = 0;
    p.report.initialize = async () => p.report;
    p.report.destroy = async () => {
      closed++;
    };
    p.reader.initialize = async () => {
      throw Error('sensitive driver details');
    };
    p.sessions.connect = async () => {
      throw Error('must not connect');
    };
    await assert.rejects(
      () => openResume(p),
      (e: any) => rejected(e) && e.message === 'UNAVAILABLE'
    );
    assert.equal(closed, 1);
  });

  it('keeps the shared session and issue time read-only, including first use', async () => {
    const token = randomBytes(20).toString('hex');
    const key = 'token:' + token;
    const db = new Map([[key, JSON.stringify({ userId: 'synthetic-id' })]]);
    const redis: any = {
      get: async (name: string) => db.get(name) ?? null,
      set: async (
        name: string,
        value: string,
        ex: string,
        ttl: number,
        nx: string
      ) => {
        assert(/^resume:iat:[a-f0-9]{64}$/.test(name) && !name.includes(token));
        assert(ex === 'EX' && ttl > 0 && nx === 'NX');
        if (!db.has(name)) db.set(name, value);
      },
    };
    assert.equal(await requireOwner({ token }, redis), 'synthetic-id');
    assert(!db.has(key + ':iat'));
    const local = [...db.keys()].find(k => k.startsWith('resume:iat:'));
    const now = Math.floor(Date.now() / 1000);
    db.set(key + ':iat', String(now - 31 * 86400));
    await assert.rejects(() => requireOwner({ token }, redis), /LOGIN/);
    db.set(key + ':iat', String(now));
    db.set(local, String(now - 31 * 86400));
    await assert.rejects(() => requireOwner({ token }, redis), /LOGIN/);
    db.set(local, String(now));
    db.set(key + ':iat', 'corrupt');
    await assert.rejects(() => requireOwner({ token }, redis), /LOGIN/);
  });
});

describe('standalone Web listener', () => {
  it('denies every other route before loading anything, including query and encoded aliases', async () => {
    const {
      createResumeServer,
    } = require('../../src/service/resume/standalone');
    let calls = 0;
    const http = createResumeServer(async () => {
      calls++;
      throw Error('not for clients');
    });
    await new Promise<void>(r => http.listen(0, '127.0.0.1', r));
    try {
      const base = 'http://127.0.0.1:' + http.address().port;
      for (const path of [
        '/api/ai',
        '/api/user',
        '/api/resume/analyses?draft=private',
        '/api/resume/analyses/other',
        '/api/resume%2fanalyses',
        '/api/resume/analyses/extra/more',
      ]) {
        const r = await fetch(base + path);
        assert.equal(r.status, 404);
        assert.match(r.headers.get('cache-control'), /no-store/);
        assert(!(await r.text()).includes('private'));
      }
      const uri = base + '/api/resume/analyses';
      assert.equal(
        (
          await fetch(uri, {
            method: 'OPTIONS',
            headers: { Origin: 'https://www.agent-journey.cn' },
          })
        ).status,
        204
      );
      assert.equal(
        (
          await fetch(uri, {
            headers: { Origin: 'https://other.fixture.invalid' },
          })
        ).status,
        403
      );
      assert.equal(calls, 0);
      for (let i = 0; i < 2; i++) {
        const r = await fetch(uri);
        assert.equal(r.status, 503);
        assert(!(await r.text()).includes('not for clients'));
      }
      assert.equal(calls, 2); // a failed cold start must not poison the next request
    } finally {
      http.close();
    }
  });
  it('shares only the successful in-flight bootstrap and keeps the main function paused', async () => {
    const {
      createResumeServer,
    } = require('../../src/service/resume/standalone');
    let calls = 0;
    const server = createResumeServer(async () => {
      calls++;
      return {};
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    try {
      const url =
        'http://127.0.0.1:' + server.address().port + '/api/resume/analyses';
      const replies = await Promise.all([fetch(url), fetch(url)]);
      assert.deepEqual(
        replies.map(r => r.status),
        [401, 401]
      );
      assert.equal(calls, 1);
    } finally {
      server.close();
    }
    const { fcFixture } = require('./fcFixture');
    const logs: string[] = [];
    const main = await fcFixture(undefined, logs);
    try {
      const logged = logs.length;
      const r = await fetch(
        'http://127.0.0.1:' + main.address().port + '/api/resume/analyses'
      );
      assert.equal(r.status, 503);
      assert.equal(((await r.json()) as any).code, 'PAUSED');
      assert.equal(logs.length, logged);
    } finally {
      main.close();
    }
  });
});
