import 'reflect-metadata';
import { strict as assert } from 'assert';
import { randomBytes } from 'crypto';
import { DataSource } from 'typeorm';
import { MemberEntitlementEntity } from '../../src/entity/memberEntitlement';
import { UserEntity } from '../../src/entity/user';
import { EntitlementService } from '../../src/service/entitlement';
import { prepareShared, sharedMember } from '../../src/service/resume/shared';
import { fcFixture } from './fcFixture';

const secret = () => randomBytes(32).toString('base64');
const example = () => ({
  NODE_ENV: 'production', FC_FUNCTION_NAME: 'fe-journey-main',
  DB_HOST: 'fixture.invalid', DB_USER: 'site_app', DB_PASS: secret(),
  LLM_PROVIDER: 'deepseek', LLM_API_KEY: 'sk-' + randomBytes(24).toString('hex'),
  REDIS_PASS: secret(), RESUME_KEY: secret(),
});
describe('shared Web resume activation', () => {
  it('fails closed on absent/invalid/overlapping root key, old config and other functions', () => {
    const env = example();
    for (const patch of [
      { RESUME_KEY: undefined }, { RESUME_KEY: '' }, { RESUME_KEY: 'invalid' },
      { RESUME_KEY: env.DB_PASS }, { RESUME_KEY: env.REDIS_PASS },
      { OSS_ACCESS_KEY_SECRET: env.RESUME_KEY }, { RSM_POLICY: 'write:20' },
      { RESUME_MODE: 'write' }, { FC_FUNCTION_NAME: 'other' },
      { FC_FUNCTION_NAME: undefined }, { FC_FUNC_NAME: 'other' },
      { NODE_ENV: 'local' }, { DEBUG: '*' }, { DB_HOST: undefined },
      { DB_PASS: undefined }, { DB_USER: undefined },
    ]) assert.throws(() => prepareShared({ ...env, ...patch }), /PAUSED/);
  });
  it('reuses existing DB and provider without logging, separate root, bounded writes; read-only preserves private history', () => {
    const e = example();
    const p = prepareShared(e), o = p.report.options;
    assert(o.type === 'mysql');
    assert(!p.report.isInitialized && o.host === e.DB_HOST && o.database === 'fe-journey');
    assert(o.username === e.DB_USER && o.password === e.DB_PASS && !o.logging && !o.synchronize && !o.migrationsRun);
    const ssl = o.ssl as { verifyIdentity: boolean; rejectUnauthorized: boolean; minVersion: string; };
    assert(ssl.verifyIdentity && ssl.rejectUnauthorized && ssl.minVersion === 'TLSv1.2');
    assert.deepEqual(o.entities, []);
    assert.equal(p.limits.dailyAttempts, 20);
    assert.equal(typeof p.analyze, 'function');
    for (const read of [prepareShared(e, false), prepareShared({...e,LLM_PROVIDER:'openai'}), prepareShared({...e,LLM_API_KEY:undefined}), prepareShared({...e,DB_PASS:e.LLM_API_KEY})]) {
      assert.equal(read.analyze, null); assert.equal(read.limits.dailyAttempts,0);
      assert.equal(read.vault.owner('synthetic-owner'), p.vault.owner('synthetic-owner'));
    }
  });
  it('leaves the shared FC paused without settings, before any database or app service is touched', async () => {
    const events: string[] = [];
    const server = await fcFixture(undefined, events);
    const before = events.length;
    try {
      const target =
        'http://127.0.0.1:' +
        (server.address() as any).port +
        '/api/resume/analyses';
      for (const method of ['GET', 'POST', 'DELETE']) {
        const r = await fetch(target, { method });
        assert.equal(r.status, 503);
        assert.equal(((await r.json()) as any).code, 'PAUSED');
      }
      assert.equal(events.length, before);
    } finally {
      server.close();
    }
  });
});
describe('shared membership projection without the site SQL logger', () => {
  it('uses real TypeORM query construction and entitlement rules, with only the driver transport substituted', async () => {
    const uid = 'synthetic-member';
    const observed: string[] = [];
    const metadata: string[] = [];
    const db = new DataSource({
      type: 'mysql',
      database: 'fe-journey',
      connectorPackage: 'mysql2',
      entities: [MemberEntitlementEntity, UserEntity],
      logging: true,
      logger: new Proxy({} as any, {
        get:
          () =>
          (...args: unknown[]) =>
            observed.push(JSON.stringify(args.slice(0, 2))),
      }),
    });
    // Build metadata only. No initialize, network or database configured.
    await (db as any).buildMetadatas();
    db.subscribers.push({
      beforeQuery: () => {
        observed.push('subscriber');
      },
    });
    const source = new EntitlementService();
    source.membershipConfig = {};
    source.entModel = db.getRepository(MemberEntitlementEntity);
    const driver = db.driver as any,
      originalLogger = db.logger;
    let kind = 'none',
      inUse = 0;
    driver.obtainMasterConnection = async () => {
      if (kind === 'acquire-error') {
        kind = 'legacy';
        throw Error('synthetic transient checkout failure');
      }
      inUse++;
      return {
        release() {
          inUse--;
        },
        query(
          sql: string,
          values: unknown[],
          done: (err: Error | null, rows?: unknown[]) => void
        ) {
          if (!values.includes(uid)) return done(Error('wrong owner'));
          metadata.push(sql);
          if (sql.includes('member_entitlement')) {
            if (kind === 'error')
              return done(Error('synthetic private query failed'));
            return done(
              null,
              kind === 'paid' ? [{ MemberEntitlementEntity_id: 1 }] : []
            );
          }
          if (sql.includes('mcp_account'))
            return done(
              null,
              kind === 'skill' ? [{ tier_expire_at: '2099-01-01' }] : []
            );
          if (sql.includes('user'))
            return done(null, [
              {
                isMember: 1,
                memberDate:
                  kind === 'legacy' || kind === 'error'
                    ? '2099-01-01'
                    : '2000-01-01',
              },
            ]);
          done(Error('unexpected operation'));
        },
      };
    };
    // Baseline control proves the existing logger sees this synthetic id.
    await db.query('SELECT 1 WHERE ? IS NOT NULL /* user */', [uid]);
    assert(observed.some(x => x.includes(uid)));
    observed.length = 0;
    metadata.length = 0;
    for (const mode of [
      'none',
      'paid',
      'skill',
      'legacy',
      'error',
      'acquire-error',
    ]) {
      kind = mode;
      assert.equal(
        await sharedMember(source, uid),
        ['paid', 'skill', 'legacy'].includes(mode),
        mode
      );
      assert.equal(observed.length, 0);
      assert.equal(inUse, 0);
    }
    const legacy = metadata.find(sql =>
      sql.includes(
        'FROM ' + String.fromCharCode(96) + 'user' + String.fromCharCode(96)
      )
    );
    assert(legacy);
    const projection = legacy.split(' FROM ')[0];
    assert(
      projection.includes('isMember') &&
        projection.includes('memberDate') &&
        !/phoneNumber|password|nickName|\.id|\x60id\x60/.test(projection)
    );
    assert(metadata.every(sql => !/\b(meta|orderId|password)\b/.test(sql)));
    source.membershipConfig = { freeForAll: true };
    assert.equal(await sharedMember(source, uid), true);
    assert.equal(await sharedMember(null, uid), false);
    assert.equal(db.logger, originalLogger);
    assert.equal(source.entModel, db.getRepository(MemberEntitlementEntity));
    await db.query('SELECT 1 WHERE ? IS NOT NULL /* user */', [uid]);
    assert(observed.some(x => x.includes(uid)));
  });
});
