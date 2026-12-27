import { DataSource } from 'typeorm';
import type { IncomingMessage } from 'http';
import { UserEntity } from '../../entity/user';
import type { EntitlementService } from '../entitlement';
import { membershipReader, requireOwner, SessionStore } from './auth';
import { deepSeek } from './client';
import type { Runtime } from './http';
import { check, ResumeError } from './input';
import { DEFAULT_LIMITS, ReportStore } from './store';
import { ReportVault } from './vault';

// Exactly one new independent root key. Existing Web FC is the trusted app boundary.
// Keep paid creation bounded and release-controlled; a read-only revision preserves history/deletion.
export const INITIAL_DAILY_ATTEMPTS = 20;
export const WRITES_ENABLED = true;
export function prepareShared(env: NodeJS.ProcessEnv, writes = WRITES_ENABLED) {
  try {
    const names = [env.FC_FUNCTION_NAME, env.FC_FUNC_NAME].filter(Boolean);
    check(
      env.NODE_ENV === 'production' && names.length > 0 &&
      names.every(n => n === 'fe-journey-main') && !env.DEBUG && !env.NODE_DEBUG &&
      env.RESUME_KEY && !Object.keys(env).some(k => k !== 'RESUME_KEY' && /^(RESUME_|RSM_)/.test(k)),
      'PAUSED'
    );
    const key = env.RESUME_KEY;
    check(!Object.entries(env).some(([k, v]) => k !== 'RESUME_KEY' && v === key), 'PAUSED');
    const vault = new ReportVault(key);
    const { DB_HOST: host, DB_USER: username, DB_PASS: password } = env;
    check(host && host.length <= 253 && /^[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(host) &&
      username?.trim() && password?.trim(), 'PAUSED');
    const model = writes && (env.LLM_PROVIDER || 'deepseek') === 'deepseek' &&
      env.LLM_API_KEY && /^sk-[A-Za-z0-9_-]{16,253}$/.test(env.LLM_API_KEY) &&
      !Object.entries(env).some(([k,v]) => k !== 'LLM_API_KEY' && v === env.LLM_API_KEY)
      ? env.LLM_API_KEY : null;
    // A dedicated no-log pool, not new infrastructure or credentials. Do not reuse
    // the main TypeORM logger, mutate its settings or invoke schema migrations.
    const report = new DataSource({
      type: 'mysql', connectorPackage: 'mysql2', host, username, password,
      database: 'fe-journey', charset: 'utf8mb4', logging: false,
      synchronize: false, migrationsRun: false, dropSchema: false, entities: [],
      ssl: { rejectUnauthorized: true, verifyIdentity: true, minVersion: 'TLSv1.2' },
      connectTimeout: 3000,
      extra: { connectionLimit: 3, queueLimit: 10, enableKeepAlive: true },
    });
    return { report, vault, analyze: model ? deepSeek(model) : null,
      limits: { ...DEFAULT_LIMITS, dailyAttempts: model ? INITIAL_DAILY_ATTEMPTS : 0 } };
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
  const initialKey = env.RESUME_KEY;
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
  return async (req?: Pick<IncomingMessage, 'headers'>) => {
    check(initialKey && env.RESUME_KEY === initialKey && sessions && entitlement, 'PAUSED');
    if (req) await requireOwner(req.headers, sessions);
    if (!ready)
      ready = open().catch(error => {
        ready = undefined;
        throw error;
      });
    return ready;
  };
}
