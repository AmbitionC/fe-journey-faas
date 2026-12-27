import type { DataSource } from 'typeorm';
import { UserEntity } from '../../entity/user';
import type { EntitlementService } from '../entitlement';
import { membershipReader, SessionStore } from './auth';
import { deepSeek } from './client';
import type { Runtime } from './http';
import { check, ResumeError } from './input';
import { createResumePool } from './runtime';
import { DEFAULT_LIMITS, ReportStore } from './store';
import { ReportVault } from './vault';

// Explicitly opt in on the shared Web entry only. Never pass the process
// environment to the standalone factory or fall back to its credentials.
export function prepareShared(env: NodeJS.ProcessEnv) {
  try {
    const policy = env.RSM_POLICY;
    const write = /^write:([1-9]\d{0,3})$/.exec(policy || '');
    const dailyAttempts = write ? Number(write[1]) : 0;
    check(
      env.NODE_ENV === 'production' &&
        (policy === 'read' || (dailyAttempts > 0 && dailyAttempts <= 5000)) &&
        !Object.keys(env).some(k => k.startsWith('RESUME_')),
      'PAUSED'
    );
    const { RSM_USER: user, RSM_PASS: pass, RSM_KEY: key } = env;
    check(
      user &&
        env.DB_USER &&
        user.toLowerCase() !== env.DB_USER.toLowerCase() &&
        pass?.trim() &&
        key,
      'PAUSED'
    );
    const model = write ? env.RSM_MODEL_KEY : null;
    check(!write || (model && /^[!-~]+$/.test(model)), 'PAUSED');
    // Compare in-process only. Never return, log or use any site secret.
    const values = model ? [pass, key, model] : [pass, key];
    check(
      new Set(values).size === values.length &&
        ![env.DB_PASS, env.REDIS_PASS, env.LLM_API_KEY].some(
          v => v && values.includes(v)
        ),
      'PAUSED'
    );
    const vault = new ReportVault(key);
    const report = createResumePool({
      RESUME_DB_SCHEMA: 'fe-journey',
      RESUME_DB_HOST: env.DB_HOST,
      RESUME_DB_USER: user,
      RESUME_DB_PASS: pass,
    });
    return {
      report,
      vault,
      analyze: model ? deepSeek(model) : null,
      limits: { ...DEFAULT_LIMITS, dailyAttempts },
    };
  } catch {
    throw new ResumeError('PAUSED');
  }
}

// The site's MySQL logger includes parameter values. Scope its logger to
// these reads only: the driver shares the existing pool, not a mutable
// logger override. TypeORM's MySQL runner logs via driver.connection.
export async function sharedMember(source: EntitlementService, uid: string) {
  try {
    const db = source.entModel.manager.connection;
    if (db.options.type !== 'mysql' || db.options.database !== 'fe-journey')
      return false;
    let failed = false;
    const logger = {
      log() {},
      logQuery() {},
      logQuerySlow() {},
      logQueryError() {
        failed = true;
      },
    };
    const view: DataSource = Object.create(db, {
      logger: { value: logger },
      subscribers: { value: [] },
    });
    Object.defineProperty(view, 'driver', {
      value: Object.create(db.driver, { connection: { value: view } }),
    });
    // Acquire once outside isMember. Its optional lookups catch errors and
    // otherwise a transient checkout failure could fall through to legacy.
    const runner = view.createQueryRunner('master');
    try {
      await runner.connect();
      const users = runner.manager.getRepository(UserEntity);
      const read = membershipReader(
        runner.manager,
        source.membershipConfig,
        id =>
          users
            .createQueryBuilder('u')
            .select('u.isMember', 'isMember')
            .addSelect('u.memberDate', 'memberDate')
            .where('u.phoneNumber = :id', { id })
            .limit(1)
            .getRawOne()
      );
      return (await read(uid)) && !failed;
    } finally {
      await runner.release();
    }
  } catch {
    return false;
  }
}

export function createSharedResume(
  env: NodeJS.ProcessEnv,
  sessions: SessionStore,
  entitlement: EntitlementService
) {
  const policy = env.RSM_POLICY;
  let ready: Promise<Runtime> | undefined;
  async function open(): Promise<Runtime> {
    const p = prepareShared(env);
    check(sessions, 'PAUSED');
    try {
      await p.report.initialize();
      return {
        sessions,
        vault: p.vault,
        analyze: p.analyze,
        member: uid => sharedMember(entitlement, uid),
        store: new ReportStore(p.report, p.vault, p.limits),
      };
    } catch {
      if (p.report.isInitialized) await p.report.destroy().catch(() => {});
      throw new ResumeError('UNAVAILABLE');
    }
  }
  return async () => {
    check(env.RSM_POLICY === policy, 'PAUSED');
    if (!ready)
      ready = open().catch(error => {
        ready = undefined;
        throw error;
      });
    return ready;
  };
}
