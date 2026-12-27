import { Redis } from '@midwayjs/redis';
import { isIP } from 'net';
import { DataSource } from 'typeorm';
import { MemberEntitlementEntity } from '../../entity/memberEntitlement';
import { membershipReader } from './auth';
import { configuredKey, deepSeek } from './client';
import { Runtime } from './http';
import { check, ResumeError } from './input';
import { DEFAULT_LIMITS, ReportStore } from './store';
import { ReportVault } from './vault';

type Env = NodeJS.ProcessEnv;

function limit(raw: string, fallback: number, max: number) {
  if (raw === undefined) return fallback;
  check(/^[1-9]\d*$/.test(raw) && Number(raw) <= max, 'UNAVAILABLE');
  return Number(raw);
}

function identity(env: Env, role: 'DB' | 'MEMBER_DB' | 'SESSION') {
  const host = env['RESUME_' + role + '_HOST']?.toLowerCase();
  const username = env['RESUME_' + role + '_USER'];
  const password = env['RESUME_' + role + '_PASS'];
  check(
    host &&
      host.length <= 253 &&
      !isIP(host) &&
      /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/.test(
        host
      ) &&
      username &&
      /^[a-zA-Z0-9_-]+$/.test(username) &&
      !/^(root|default)$/i.test(username) &&
      password?.trim(),
    'UNAVAILABLE'
  );
  return { host, username, password };
}

function reportSchema(env: Env) {
  const schema = env.RESUME_DB_SCHEMA ?? 'resume_private';
  check(schema === 'fe-journey' || schema === 'resume_private', 'UNAVAILABLE');
  return schema;
}

// Construct clients without opening sockets. Neither login can fall back to
// the main application's host, service container or ORM configuration.
export function createResumePool(env: Env, role: 'DB' | 'MEMBER_DB' = 'DB') {
  return new DataSource({
    type: 'mysql',
    connectorPackage: 'mysql2',
    ...identity(env, role),
    database: role === 'DB' ? reportSchema(env) : 'fe-journey',
    charset: 'utf8mb4',
    logging: false,
    synchronize: false,
    migrationsRun: false,
    entities: role === 'DB' ? [] : [MemberEntitlementEntity],
    ssl: {
      rejectUnauthorized: true,
      verifyIdentity: true,
      minVersion: 'TLSv1.2',
    },
    connectTimeout: 3000,
    extra: { connectionLimit: 3, queueLimit: 10, enableKeepAlive: true },
  });
}

const keys = [
  'RESUME_MODE',
  'RESUME_REPORT_KEY',
  'RESUME_DB_HOST',
  'RESUME_DB_SCHEMA',
  'RESUME_DB_USER',
  'RESUME_DB_PASS',
  'RESUME_MEMBER_DB_HOST',
  'RESUME_MEMBER_DB_USER',
  'RESUME_MEMBER_DB_PASS',
  'RESUME_SESSION_HOST',
  'RESUME_SESSION_USER',
  'RESUME_SESSION_PASS',
  'MEMBERSHIP_FREE_FORCE',
  'MEMBERSHIP_FREE_UNTIL',
];
const writeKeys = [
  'RESUME_DEEPSEEK_API_KEY',
  'RESUME_FREE_DAILY',
  'RESUME_MEMBER_DAILY',
  'RESUME_MAX_ATTEMPTS',
];

export function prepareResume(source: Env) {
  const write = source.RESUME_MODE === 'write';
  check(write || source.RESUME_MODE === 'read', 'PAUSED');
  // Only inspect fields used by this mode. This is a lower bound on the
  // dedicated function's configuration, never a check of the shared env.
  const env: Env = {};
  for (const key of write ? [...keys, ...writeKeys] : keys)
    env[key] = source[key];
  const environmentBytes = Buffer.byteLength(JSON.stringify(env));
  check(environmentBytes <= 4096, 'UNAVAILABLE');
  const vault = new ReportVault(env.RESUME_REPORT_KEY);
  const db = identity(env, 'DB');
  const reader = identity(env, 'MEMBER_DB');
  const session = identity(env, 'SESSION');
  check(
    db.username !== reader.username &&
      (reportSchema(env) === 'fe-journey' || db.host !== reader.host),
    'UNAVAILABLE'
  );
  const model = configuredKey(env);
  if (write) check(model && env.RESUME_MAX_ATTEMPTS, 'UNAVAILABLE');
  const secrets = [
    db.password,
    reader.password,
    session.password,
    env.RESUME_REPORT_KEY,
  ];
  if (model) secrets.push(model);
  check(new Set(secrets).size === secrets.length, 'UNAVAILABLE');
  const limits = {
    free: limit(env.RESUME_FREE_DAILY, DEFAULT_LIMITS.free, 5),
    member: limit(env.RESUME_MEMBER_DAILY, DEFAULT_LIMITS.member, 20),
    dailyAttempts: limit(env.RESUME_MAX_ATTEMPTS, 0, 5000),
  };
  const sessions = new Redis({
    ...session,
    port: 6379,
    tls: {
      servername: session.host,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
    },
    lazyConnect: true,
    enableReadyCheck: false,
    enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false,
    maxRetriesPerRequest: 0,
    commandTimeout: 2500,
    connectTimeout: 3000,
  });
  // Do not let driver diagnostics print keys, credentials or commands.
  sessions.on('error', () => {});
  return {
    report: createResumePool(env),
    reader: createResumePool(env, 'MEMBER_DB'),
    membership: {
      freeUntil: env.MEMBERSHIP_FREE_UNTIL,
      freeForAll: env.MEMBERSHIP_FREE_FORCE === 'true',
    },
    sessions,
    vault,
    limits,
    environmentBytes,
    analyze: model ? deepSeek(model) : null,
  };
}

export async function openResume(
  p: ReturnType<typeof prepareResume>
): Promise<Runtime> {
  const opened: DataSource[] = [];
  try {
    for (const db of [p.report, p.reader]) {
      await db.initialize();
      opened.push(db);
    }
    await p.sessions.connect();
    return {
      sessions: p.sessions,
      vault: p.vault,
      member: membershipReader(p.reader, p.membership),
      store: new ReportStore(p.report, p.vault, p.limits),
      analyze: p.analyze,
    };
  } catch {
    p.sessions.disconnect();
    for (const db of opened) await db.destroy().catch(() => {});
    throw new ResumeError('UNAVAILABLE');
  }
}

// Only the standalone Web entry supplies configuration. The shared entry
// always stops before reading process.env or opening a connection.
export async function resumeRuntime(env?: Env): Promise<Runtime> {
  check(env, 'PAUSED');
  return openResume(prepareResume(env));
}
