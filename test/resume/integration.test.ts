import 'reflect-metadata';
import { strict as assert } from 'assert';
import { randomBytes, randomUUID } from 'crypto';
import { readFileSync, statSync } from 'fs';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { DataSource } from 'typeorm';
import fetch from 'node-fetch';
import { MemberEntitlementEntity } from '../../src/entity/memberEntitlement';
import { membershipReader } from '../../src/service/resume/auth';
import { ROUTE, Runtime } from '../../src/service/resume/http';
import { fcFixture } from './fcFixture';
import { ResumeError } from '../../src/service/resume/input';
import { LEASE, ReportStore, RETENTION } from '../../src/service/resume/store';
import { ReportVault } from '../../src/service/resume/vault';
import { body, result } from './synthetic';

// No implicit DB fallback. Only an expressly isolated socket pair or the CI's
// ephemeral MySQL / Redis services. NEVER reuse DB_HOST, real users or production Redis.
const sockets = process.env.RESUME_TEST_SOCKETS;
const ci =
  process.env.GITHUB_ACTIONS === 'true' && process.env.RESUME_TEST_CI === '1';
const enabled = (sockets || ci) && process.env.NODE_ENV === 'unittest';
const integration = enabled ? describe : describe.skip;

integration('resume HTTP / MySQL / Redis synthetic integration', function () {
  this.timeout(15000);
  const tokens = ['a', 'b', 'old', 'guest'].map(() =>
    randomBytes(16).toString('hex')
  );
  const [a, b, old, guest] = tokens;
  const ownerA = 'synthetic-user-a',
    ownerB = 'synthetic-user-b';
  let db: DataSource, redis: any, rt: Runtime, server: Server, base: string;
  let calls: number, now: number;
  const logged: string[] = [];
  const vault = new ReportVault(randomBytes(32).toString('base64'));
  const owner = vault.owner(ownerA);
  const history = (token = a) => request('GET', '', token);
  async function migrate(direction: 'up' | 'down') {
    const sql = readFileSync(
      'scripts/migrations/resume/' + direction + '.sql',
      'utf8'
    );
    for (const stmt of sql
      .replace(/^--.*$/gm, '')
      .split(';')
      .filter(s => s.trim()))
      await db.query(stmt);
  }
  async function request(
    method: string,
    id = '',
    token = a,
    data?: any,
    headers: any = {}
  ) {
    const response = await fetch(base + (id ? '/' + id : ''), {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { token } : {}),
        ...headers,
      },
      body:
        data === undefined
          ? undefined
          : typeof data === 'string'
          ? data
          : JSON.stringify(data),
    });
    assert.match(response.headers.get('cache-control'), /no-store/);
    const payload = response.status === 204 ? {} : await response.json();
    return { status: response.status, ...payload };
  }
  const submit = (data: any, token = a) => request('POST', '', token, data);
  const row = async (id: string) =>
    (
      await db.query(
        'SELECT * FROM resume_analysis_report WHERE owner_hash=? AND report_id=?',
        [owner, id]
      )
    )[0];
  const budget = async () =>
    (
      await db.query(
        'SELECT * FROM resume_analysis_budget WHERE owner_hash=?',
        [owner]
      )
    )[0];
  before(async () => {
    if (!ci) {
      assert.ok(statSync(sockets + '/test.sock').isSocket());
      assert.ok(statSync(sockets + '/redis.sock').isSocket());
    }
    const Redis = require('ioredis');
    redis = new Redis(
      ci ? { host: '127.0.0.1', port: 6379 } : { path: sockets + '/redis.sock' }
    );
    db = new DataSource({
      type: 'mysql',
      database: 'resume_synthetic',
      username: 'root',
      logging: false,
      entities: [MemberEntitlementEntity],
      synchronize: false,
      host: '127.0.0.1',
      charset: 'utf8mb4',
      ...(ci
        ? { password: 'testpass' }
        : { extra: { socketPath: sockets + '/test.sock' } }),
    });
    await db.initialize();
    assert.equal(
      (await db.query('SELECT DATABASE() AS name'))[0].name,
      'resume_synthetic'
    );
    await db.query(
      'CREATE TABLE IF NOT EXISTS user(phoneNumber varchar(64) PRIMARY KEY,isMember tinyint,memberDate varchar(64))'
    );
    await db.query(
      'CREATE TABLE IF NOT EXISTS member_entitlement(id int AUTO_INCREMENT PRIMARY KEY,userId varchar(64),expireAt datetime,startAt datetime,source varchar(24),meta JSON,createTime datetime,updateTime datetime)'
    );
    await db.query(
      'CREATE TABLE IF NOT EXISTS mcp_account(user_id varchar(64) PRIMARY KEY,tier varchar(24),tier_expire_at datetime)'
    );
    await migrate('down');
    await migrate('up');
    server = await fcFixture(async () => rt, logged);
    base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + ROUTE;
  });
  beforeEach(async () => {
    calls = 0;
    now = Date.now();
    for (const tbl of [
      'resume_analysis_report',
      'resume_analysis_budget',
      'user',
      'mcp_account',
      'member_entitlement',
    ]) {
      await db.query('DELETE FROM ' + tbl);
    }
    for (const [i, token] of tokens.entries()) {
      const userId = [ownerA, ownerB, ownerA, 'guest:synthetic'][i];
      await redis.set(
        'token:' + token,
        JSON.stringify({ userId, isMember: true, role: 'admin' }),
        'EX',
        300
      );
      await redis.del('token:' + token + ':iat');
    }
    await redis.set(
      'token:' + old + ':iat',
      String(Math.floor(Date.now() / 1000) - 31 * 86400),
      'EX',
      300
    );
    for (const id of [ownerA, ownerB])
      await redis.del(
        'resume:requests:' +
          vault.owner(id) +
          ':' +
          Math.floor(Date.now() / 60000)
      );
    rt = {
      vault,
      sessions: redis,
      store: new ReportStore(
        db,
        vault,
        { free: 1, member: 4, dailyAttempts: 12 },
        () => now
      ),
      member: membershipReader(db, {}),
      analyze: async () => {
        calls++;
        return result();
      },
    };
  });
  after(async () => {
    if (server)
      await new Promise<void>(resolve => server.close(() => resolve()));
    if (redis) {
      for (const token of tokens)
        await redis.del('token:' + token, 'token:' + token + ':iat');
      await redis.quit();
    }
    if (db?.isInitialized) await db.destroy();
  });

  it('reads only the entitlement id to check existence, without order metadata', async () => {
    await db.query(
      "INSERT INTO member_entitlement(userId,expireAt,source) VALUES(?,DATE_ADD(NOW(),INTERVAL 1 DAY),'trial')",
      [ownerA]
    );
    const original = db.logger.logQuery;
    const selections: string[] = [];
    // Capture only projected column names from the synthetic connection.
    db.logger.logQuery = sql => {
      const match = sql.match(/^SELECT (.+?) FROM `member_entitlement`/i);
      if (match) {
        for (const column of match[1].matchAll(/\.`(\w+)`/g)) {
          selections.push(column[1]);
        }
      }
    };
    try {
      assert.equal(await rt.member(ownerA), true);
      assert.deepEqual(selections, ['id']);
    } finally {
      db.logger.logQuery = original;
    }
  });

  it('uses the FC entry, keeps existing stream CORS and whoami, and contains private failures', async () => {
    const root = base.slice(0, -ROUTE.length);
    assert.equal((await fetch(root + '/api/ai/whoami')).status, 200);
    assert.equal(
      (
        await fetch(root + '/api/ai/chat/stream', {
          method: 'OPTIONS',
          headers: { origin: 'https://www.agent-journey.cn' },
        })
      ).status,
      204
    );
    assert.equal((await fetch(root + '/copilotkit')).status, 410);
    const sample = body();
    sample.document.blocks[0].text = 'PRIVATE_CANARY 合成项目评测材料';
    rt.analyze = async () => {
      throw new Error('PRIVATE_CANARY');
    };
    const answer = await submit(sample);
    assert.equal(answer.status, 502);
    assert.doesNotMatch(JSON.stringify(answer), /PRIVATE_CANARY/);
    assert.equal(logged.length, 0);
    assert.equal(
      (
        await request('GET', '', a, undefined, {
          origin: 'https://example.vercel.app',
        })
      ).status,
      403
    );
    assert.equal((await request('GET', randomUUID() + '?extra=1')).status, 422);
  });

  it('refuses anonymous, stale, guest, forged sessions for every verb, disallows raw files and foreign origins', async () => {
    const id = randomUUID();
    for (const token of ['', old, guest, 'forged-999999999999999']) {
      for (const [method, path] of [
        ['GET', ''],
        ['POST', ''],
        ['GET', id],
        ['DELETE', id],
      ]) {
        const r = await request(
          method,
          path,
          token,
          method === 'POST' ? body() : undefined
        );
        assert.equal(r.status, 401);
      }
    }
    assert.equal((await request('POST', '', a, 'not-json')).status, 422);
    assert.equal((await request('POST', '', a, 'a'.repeat(70000))).status, 413);
    assert.equal(
      (
        await request('POST', '', a, 'raw', {
          'Content-Type': 'application/pdf',
        })
      ).status,
      415
    );
    assert.equal(
      (
        await request('OPTIONS', '', a, undefined, {
          Origin: 'https://evil.invalid',
        })
      ).status,
      403
    );
    assert.equal(
      (
        await request('OPTIONS', '', a, undefined, {
          Origin: 'https://www.agent-journey.cn',
        })
      ).status,
      204
    );
    assert.equal((await submit({ ...body(), userId: ownerB })).status, 422);
    assert.equal(calls, 0);
  });

  it('projects exactly two edits, unlocks the same ID through actual entitlements, downgrades on expiry, deletes', async () => {
    const data = body();
    const first = await submit(data);
    assert.equal(first.status, 200);
    const preview = first.data.report;
    assert.equal(preview.edits.length, 2);
    assert.equal(preview.ratings.length, 3);
    assert.equal(preview.access, 'preview');
    assert.ok(
      !/projects|plan|speech|question|cipher|owner|fingerprint/.test(
        JSON.stringify(first)
      )
    );
    assert.equal((await history(b)).data.items.length, 0);
    assert.equal((await request('GET', data.requestId, b)).status, 404);
    assert.equal((await request('DELETE', data.requestId, b)).status, 404);
    assert.equal(
      (
        await request('GET', data.requestId, '', undefined, {
          Authorization: 'Bearer ' + a,
        })
      ).status,
      200
    );
    const stored = await row(data.requestId);
    assert.equal(stored.state, 'ready');
    assert.ok(
      stored.prompt_version &&
        stored.rubric_version &&
        stored.schema_version &&
        stored.model_returned
    );
    assert.ok(
      !JSON.stringify(stored).includes(ownerA) &&
        !stored.full_cipher.includes('慢查询')
    );
    await db.query(
      "INSERT INTO member_entitlement(userId,expireAt,source) VALUES(?,DATE_ADD(NOW(),INTERVAL 1 DAY),'trial')",
      [ownerA]
    );
    const opened = (await request('GET', data.requestId)).data;
    assert.equal(opened.id, first.data.id);
    assert.equal(opened.report.access, 'full');
    assert.equal(opened.report.edits.length, 3);
    assert.ok(opened.report.projects[0].speech && opened.report.plan.length);
    await db.query(
      'UPDATE member_entitlement SET expireAt=DATE_SUB(NOW(),INTERVAL 1 DAY)'
    );
    assert.deepEqual(
      (await request('GET', data.requestId)).data.report,
      preview
    );
    await db.query(
      "INSERT INTO mcp_account VALUES(?,'member',DATE_ADD(NOW(),INTERVAL 1 DAY))",
      [ownerA]
    );
    assert.equal(
      (await request('GET', data.requestId)).data.report.access,
      'full'
    );
    await db.query("UPDATE mcp_account SET tier='free'");
    await db.query("INSERT INTO user VALUES(?,1,'2099-10-01 00:00:00')", [
      ownerA,
    ]);
    assert.equal(
      (await request('GET', data.requestId)).data.report.access,
      'full'
    );
    await db.query("UPDATE user SET memberDate='2001-01-01 00:00:00'");
    assert.equal(
      (await request('GET', data.requestId)).data.report.access,
      'preview'
    );
    rt.member = async () => {
      throw new Error('no entitlement service');
    };
    assert.equal(
      (await request('GET', data.requestId)).data.report.access,
      'preview'
    );
    rt.analyze = null;
    assert.equal((await submit(body())).status, 503);
    assert.equal((await request('DELETE', data.requestId)).status, 200);
    assert.equal((await request('GET', data.requestId)).status, 404);
    assert.equal((await history()).data.items.length, 0);
    const tombstone = await row(data.requestId);
    for (const field of ['preview_cipher', 'full_cipher', 'document_mac'])
      assert.equal(tombstone[field], null);
    assert.equal(calls, 1);
  });

  it('serializes retries, cross-key dedup and distinct drafts with one free slot per owner', async () => {
    const d = body();
    rt.analyze = async () => {
      calls++;
      await new Promise(r => setTimeout(r, 60));
      return result();
    };
    const replies = await Promise.all(
      Array.from({ length: 8 }, (_, i) => submit(i % 2 ? d : body()))
    );
    assert.equal(calls, 1);
    assert.equal(new Set(replies.map(r => r.data.id)).size, 1);
    const other = body();
    other.document.blocks[0].text += '不同';
    assert.equal((await submit(other)).status, 429);
    assert.equal((await submit(body(), b)).status, 200);
    assert.equal(calls, 2);
    assert.equal((await budget()).successes, 1);
    const id = replies[0].data.id;
    assert.equal((await submit({ ...other, requestId: id })).status, 409);
    await request('DELETE', id);
    assert.equal((await submit({ ...d, requestId: id })).status, 404);
    assert.equal((await submit(body())).status, 429);
  });

  it('does not oversubscribe when different documents race, resets at Beijing midnight', async () => {
    now = Date.parse('2026-12-20T15:59:50Z');
    const requests = Array.from({ length: 6 }, (_, i) => {
      const d = body();
      d.document.blocks[0].text += '稿件' + i;
      return d;
    });
    const replies = await Promise.all(requests.map(d => submit(d)));
    assert.equal(replies.filter(r => r.status === 200).length, 1);
    assert.ok(replies.every(r => [200, 429].includes(r.status)));
    assert.equal(calls, 1);
    now += 12000;
    assert.equal((await submit(body())).status, 200);
    assert.equal(calls, 2);
  });

  it('keeps same-document lookup live under concurrency pressure and charges only real reservations', async () => {
    const c = randomBytes(16).toString('hex');
    await redis.set(
      'token:' + c,
      JSON.stringify({ userId: 'synthetic-user-c' }),
      'EX',
      60
    );
    let release: () => void, ready: () => void;
    const both = new Promise<void>(resolve => (ready = resolve));
    const hold = new Promise<void>(resolve => (release = resolve));
    rt.analyze = async () => {
      if (++calls === 2) ready();
      await hold;
      return result();
    };
    const first = body();
    const active = Promise.all([submit(first), submit(body(), b)]);
    try {
      await both;
      assert.equal((await submit(first)).status, 202);
      assert.equal((await submit(body(), c)).status, 429);
      assert.equal((await history(c)).data.items.length, 0);
      assert.equal(
        (
          await db.query(
            "SELECT attempts FROM resume_analysis_budget WHERE owner_hash='global'"
          )
        )[0].attempts,
        2
      );
    } finally {
      release();
      await active;
      await redis.del('token:' + c, 'token:' + c + ':iat');
    }
    assert.equal(calls, 2);
  });

  it('enforces the fleet limit and rechecks credentials before returning a paid response', async () => {
    rt.store = new ReportStore(
      db,
      vault,
      { free: 2, member: 4, dailyAttempts: 1 },
      () => now
    );
    rt.member = membershipReader(db, { freeForAll: true });
    const d = body();
    rt.analyze = async () => {
      calls++;
      await redis.del('token:' + a);
      return result();
    };
    const expired = await submit(d);
    assert.equal(expired.status, 401);
    assert.ok(!expired.data);
    assert.equal((await submit(body(), b)).status, 429);
    assert.equal(calls, 1);
    await redis.set(
      'token:' + a,
      JSON.stringify({ userId: ownerA }),
      'EX',
      300
    );
    assert.equal(
      (await request('GET', d.requestId)).data.report.access,
      'full'
    );
    rt.member = membershipReader(db, { freeUntil: '2000-01-01T00:00:00Z' });
    assert.equal(
      (await request('GET', d.requestId)).data.report.access,
      'preview'
    );
    assert.equal(calls, 1);
  });

  it('denies missing or unreadable session metadata and handles malformed cached identities', async () => {
    await redis.set('token:' + a + ':iat', 'invalid', 'EX', 60);
    assert.equal((await history()).status, 401);
    await redis.set('token:' + a, '{', 'EX', 60);
    assert.equal((await request('DELETE', randomUUID())).status, 401);
    rt.sessions = {
      ...rt.sessions,
      get: async () => {
        throw new Error('PRIVATE_CANARY');
      },
    };
    const denied = await submit(body());
    assert.equal(denied.status, 503);
    assert.doesNotMatch(JSON.stringify(denied), /PRIVATE_CANARY/);
    assert.equal(calls, 0);
  });

  it('does not resurrect deleted reports even if the provider ignores cancellation', async () => {
    let complete: () => void, started: () => void;
    const signal = new Promise<void>(r => (started = r));
    const wait = new Promise<void>(r => (complete = r));
    rt.analyze = async () => {
      calls++;
      started();
      await wait;
      return result();
    };
    const d = body();
    const running = submit(d);
    await signal;
    assert.equal((await request('GET', d.requestId)).status, 202);
    assert.equal((await request('DELETE', d.requestId)).status, 200);
    complete();
    assert.equal((await running).status, 404);
    assert.equal((await row(d.requestId)).state, 'deleted');
    assert.equal((await budget()).successes, 0);
    assert.equal((await submit(body())).status, 200);
  });

  it('returns successful quota after timeout, caps failed attempts, and retries only on a fresh ID', async () => {
    rt.analyze = async () => {
      calls++;
      throw new ResumeError('TIMEOUT');
    };
    const d = body();
    assert.equal((await submit(d)).status, 504);
    assert.equal((await submit(d)).data.status, 'failed');
    assert.equal(calls, 1);
    assert.equal((await budget()).successes, 0);
    for (let i = 0; i < 3; i++)
      assert.equal((await submit(body())).status, 504);
    assert.equal((await submit(body())).status, 429);
    assert.equal(calls, 4);
    assert.equal((await budget()).successes, 0);
    assert.equal((await row(d.requestId)).full_cipher, null);
  });

  it('recovers a lost lease and refuses late settlement, with no automatic provider replay', async () => {
    const d = body();
    await rt.store.reserve(owner, d.requestId, d.document, false);
    now += LEASE + 5;
    assert.equal((await request('GET', d.requestId)).data.status, 'uncertain');
    assert.equal((await submit(d)).data.status, 'uncertain');
    assert.equal(calls, 0);
    assert.equal(
      await rt.store.finish(owner, d.requestId, { error: 'OUTPUT' }),
      false
    );
    assert.equal((await submit(body())).status, 200);
    now += RETENTION + 1;
    assert.equal((await history()).data.items.length, 0);
    assert.equal(await row(d.requestId), undefined);
  });

  it('handles ambiguous commit failures before/after real SQL commit, with no double charge', async () => {
    const original = rt.store.finish.bind(rt.store);
    for (const committed of [false, true]) {
      const d = body();
      rt.store.finish = async (...args) => {
        if ('reports' in args[2]) {
          if (committed) await original(...args);
          throw new Error('synthetic connection lost');
        }
        return original(...args);
      };
      assert.equal((await submit(d)).code, 'UNCERTAIN');
      const retry = await submit(d);
      assert.equal(retry.data.status, committed ? 'ready' : 'uncertain');
      assert.equal((await budget()).successes, committed ? 1 : 0);
    }
    assert.equal(calls, 2);
  });

  it('applies the per-owner request fuse while preserving deletion', async () => {
    const d = body();
    await submit(d);
    for (const minute of [
      Math.floor(Date.now() / 60000),
      Math.floor(Date.now() / 60000) + 1,
    ]) {
      await redis.set(
        'resume:requests:' + owner + ':' + minute,
        '60',
        'EX',
        90
      );
    }
    assert.equal((await history()).status, 429);
    assert.equal((await request('DELETE', d.requestId)).status, 200);
  });
  it('clears expired content without list traffic, retaining active reports and budgets', async () => {
    const stale = body(),
      active = body();
    await submit(stale);
    await submit(active, b);
    await db.query(
      'UPDATE resume_analysis_report SET expires_ms=1 WHERE owner_hash=?',
      [owner]
    );
    await db.query(
      'UPDATE resume_analysis_budget SET updated_ms=1 WHERE owner_hash=?',
      [owner]
    );
    assert.equal((await request('GET', stale.requestId)).status, 404);
    const sql = readFileSync('scripts/maintenance/resume-expired.sql', 'utf8');
    // The housekeeping script uses session-scoped @variables.
    const runner = db.createQueryRunner();
    try {
      for (const stmt of sql
        .replace(/^--.*$/gm, '')
        .split(';')
        .filter(s => s.trim()))
        await runner.query(stmt);
    } finally {
      await runner.release();
    }
    assert.equal(await row(stale.requestId), undefined);
    assert.equal(await budget(), undefined);
    assert.equal((await request('GET', active.requestId, b)).status, 200);
    assert.equal(
      (
        await db.query(
          'SELECT successes FROM resume_analysis_budget WHERE owner_hash=?',
          [vault.owner(ownerB)]
        )
      )[0].successes,
      1
    );
  });

  it('limits independent expiry batches to 200 reports and 100 inactive budgets, then drains to zero', async () => {
    const runner = db.createQueryRunner();
    const read = readFileSync('scripts/maintenance/resume-backlog.sql', 'utf8');
    const clean = readFileSync('scripts/maintenance/resume-expired.sql', 'utf8')
      .replace(/^--.*$/gm, '')
      .split(';')
      .filter(s => s.trim());
    const status = async (reports: number, budgets: number) => {
      const rows = await runner.query(read);
      const expected = { expired_reports: reports, inactive_budgets: budgets };
      assert.equal(rows.length, 2);
      for (const row of rows) {
        assert.deepEqual(Object.keys(row).sort(), [
          'category',
          'oldest_overdue_seconds',
          'pending_rows',
        ]);
        assert.equal(Number(row.pending_rows), expected[row.category]);
        assert.equal(
          Number(row.oldest_overdue_seconds) > 0,
          expected[row.category] > 0
        );
      }
    };
    try {
      const active = body();
      await submit(active);
      await status(0, 0);
      const ids = Array.from({ length: 201 }, () => randomUUID());
      await runner.query(
        'INSERT INTO resume_analysis_report(owner_hash,report_id,state,created_ms,expires_ms,model_alias,prompt_version,rubric_version,schema_version,consent_version,key_version) VALUES ' +
          ids
            .map(() => "(?,?,'deleted',0,1,'fixture','test','test',1,'test',1)")
            .join(','),
        ids.flatMap(id => [owner, id])
      );
      const owners = Array.from({ length: 101 }, (_, i) =>
        vault.owner('expired-fixture-' + i)
      );
      await runner.query(
        'INSERT INTO resume_analysis_budget(owner_hash,day_no,updated_ms) VALUES ' +
          owners.map(() => '(?,1,1)').join(','),
        owners
      );
      await status(201, 101);
      for (const remaining of [1, 0, 0]) {
        for (const stmt of clean) await runner.query(stmt);
        await status(remaining, remaining);
      }
      assert.equal((await request('GET', active.requestId)).status, 200);
      assert.equal((await budget()).successes, 1);
    } finally {
      await runner.release();
    }
  });

  it('rolls back and reapplies only the new schema', async () => {
    await migrate('down');
    assert.equal(
      (await db.query("SHOW TABLES LIKE 'resume_analysis_%'")).length,
      0
    );
    assert.equal(
      (await db.query("SHOW TABLES LIKE 'member_entitlement'")).length,
      1
    );
    await migrate('up');
    assert.equal(
      (await db.query("SHOW TABLES LIKE 'resume_analysis_%'")).length,
      2
    );
  });
});
