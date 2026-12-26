import { DataSource } from 'typeorm';
import { MemberEntitlementEntity } from '../../entity/memberEntitlement';
import { MembershipConfig } from '../../common/membership';
import { membershipReader, SessionStore } from './auth';
import { configuredKey, deepSeek } from './client';
import { Runtime } from './http';
import { check } from './input';
import { DEFAULT_LIMITS, ReportStore } from './store';
import { ReportVault } from './vault';

let instance: Promise<Runtime> | undefined;
function capped(raw: string, fallback: number, max: number) {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= max ? n : fallback;
}

// Lazy, isolated pool. No schema sync, SQL logging, connection or secret required
// at FC boot. Nothing in this module changes the other apps' provider or limits.
export function resumeRuntime(
  sessions: SessionStore,
  config: MembershipConfig
): Promise<Runtime> {
  if (!instance) {
    instance = connect(sessions, config, process.env).catch(e => {
      instance = undefined;
      throw e;
    });
  }
  return instance;
}
async function connect(
  sessions: SessionStore,
  config: MembershipConfig,
  env: NodeJS.ProcessEnv
): Promise<Runtime> {
  check(env.RESUME_MODE === 'read' || env.RESUME_MODE === 'write', 'PAUSED');
  check(sessions, 'UNAVAILABLE');
  const vault = new ReportVault(env.RESUME_REPORT_KEY);
  const db = createResumePool(env);
  await db.initialize();
  const apiKey = configuredKey(env);
  return {
    sessions,
    vault,
    member: membershipReader(db, config),
    store: new ReportStore(db, vault, {
      free: capped(env.RESUME_FREE_DAILY, DEFAULT_LIMITS.free, 5),
      member: capped(env.RESUME_MEMBER_DAILY, DEFAULT_LIMITS.member, 20),
      dailyAttempts: capped(
        env.RESUME_MAX_ATTEMPTS,
        DEFAULT_LIMITS.dailyAttempts,
        5000
      ),
    }),
    analyze: apiKey ? deepSeek(apiKey) : null,
  };
}

// Only the database host is shared. A missing scoped login must not silently
// give this pool the main application's database permissions.
export function createResumePool(env: NodeJS.ProcessEnv) {
  check(
    env.DB_HOST && env.RESUME_DB_USER?.trim() && env.RESUME_DB_PASS?.trim(),
    'UNAVAILABLE'
  );
  return new DataSource({
    type: 'mysql',
    host: env.DB_HOST,
    username: env.RESUME_DB_USER,
    password: env.RESUME_DB_PASS,
    database: 'fe-journey',
    charset: 'utf8mb4',
    logging: false,
    synchronize: false,
    migrationsRun: false,
    entities: [MemberEntitlementEntity],
    connectTimeout: 3000,
    extra: { connectionLimit: 3, queueLimit: 10, enableKeepAlive: true },
  });
}
