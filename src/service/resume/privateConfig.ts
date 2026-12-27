import { createHash } from 'crypto';
import type { IncomingMessage } from 'http';
import * as OSS from 'ali-oss';
import type { EntitlementService } from '../entitlement';
import { rateLimit, requireOwner, SessionStore } from './auth';
import type { Runtime } from './http';
import { deepSeek } from './client';
import { check, ResumeError } from './input';
import { prepareShared, sharedMember } from './shared';
import { DEFAULT_LIMITS, ReportStore } from './store';

const BUCKET = 'aj-fc-private-hz-7d9c42';
const ENDPOINT = 'https://oss-cn-hangzhou-internal.aliyuncs.com';
const HOST = BUCKET + '.oss-cn-hangzhou-internal.aliyuncs.com';
const MAX_BYTES = 4096;
// A separately reviewed release must replace null with the SHA-256 of the
// exact approved material bytes (containing a random 256-bit root key).
// Never source this anchor from active/material OSS, request data or env.
// This disabled candidate must not silently become a first-read trust anchor.
const RELEASE_MATERIAL_COMMITMENT: string | null = null;
export const ACTIVE_OBJECT = 'resume-config/active.json';
export const MATERIAL_OBJECT = 'resume-config/v1/material.json';
type PrivateKey = typeof ACTIVE_OBJECT | typeof MATERIAL_OBJECT;
type Reader = (key: PrivateKey) => Promise<Buffer>;

export function roleOptions(env: NodeJS.ProcessEnv) {
  const fn = env.FC_FUNC_NAME || env.FC_FUNCTION_NAME;
  const accessKeyId = env.ALIBABA_CLOUD_ACCESS_KEY_ID;
  const accessKeySecret = env.ALIBABA_CLOUD_ACCESS_KEY_SECRET;
  const stsToken = env.ALIBABA_CLOUD_SECURITY_TOKEN;
  check(
    env.NODE_ENV === 'production' &&
      fn === 'fe-journey-main' &&
      !env.DEBUG &&
      !env.NODE_DEBUG &&
      accessKeyId?.trim() &&
      accessKeySecret?.trim() &&
      stsToken?.trim() &&
      accessKeyId !== env.OSS_ACCESS_KEY_ID,
    'PAUSED'
  );
  return {
    bucket: BUCKET,
    endpoint: ENDPOINT,
    region: 'oss-cn-hangzhou',
    secure: true,
    accessKeyId,
    accessKeySecret,
    stsToken,
    timeout: 3000,
    retryMax: 0,
  };
}

function client(env: NodeJS.ProcessEnv) {
  const options = roleOptions(env);
  const urllib = require('urllib');
  // The only accepted transport is this fixed regional private endpoint.
  // Never use untrusted request headers or old site OSS keys as credentials.
  return new OSS({
    ...options,
    refreshSTSToken: async () => {
      const { accessKeyId, accessKeySecret, stsToken } = roleOptions(env);
      return { accessKeyId, accessKeySecret, stsToken };
    },
    urllib: {
      request: (url: string, params: Record<string, unknown>) => {
        const u = new URL(url);
        check(
          u.protocol === 'https:' &&
            u.hostname === HOST &&
            !u.username &&
            !u.password &&
            (!u.port || u.port === '443'),
          'PAUSED'
        );
        return urllib.request(url, {
          ...params,
          followRedirect: false,
          maxRedirects: 0,
        });
      },
    },
  } as any);
}

export async function readPrivateObject(
  key: PrivateKey,
  oss: OSS
): Promise<Buffer> {
  try {
    check(key === ACTIVE_OBJECT || key === MATERIAL_OBJECT, 'PAUSED');
    const { res, stream } = await oss.getStream(key);
    try {
      const headers = res.headers;
      const length = Number(headers['content-length']);
      check(
        res.status === 200 &&
          headers['x-oss-server-side-encryption'] === 'AES256' &&
          Number.isSafeInteger(length) &&
          length > 0 &&
          length <= MAX_BYTES,
        'PAUSED'
      );
      let total = 0;
      const parts: Buffer[] = [];
      for await (const chunk of stream) {
        const b = Buffer.from(chunk);
        total += b.length;
        check(total <= length && total <= MAX_BYTES, 'PAUSED');
        parts.push(b);
      }
      check(total === length, 'PAUSED');
      return Buffer.concat(parts);
    } finally {
      stream.destroy();
    }
  } catch {
    throw new ResumeError('PAUSED');
  }
}

function exact(raw: Buffer, keys: string[]) {
  check(
    Buffer.isBuffer(raw) && raw.length > 0 && raw.length <= MAX_BYTES,
    'PAUSED'
  );
  const text = raw.toString('utf8');
  check(Buffer.from(text, 'utf8').equals(raw), 'PAUSED');
  let v: any;
  try {
    v = JSON.parse(text);
  } catch {
    throw new ResumeError('PAUSED');
  }
  check(
    v &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      v.schemaVersion === 1 &&
      Object.keys(v).sort().join(',') === keys.sort().join(','),
    'PAUSED'
  );
  return v;
}

function policy(raw: Buffer) {
  // A separate exact-version policy allows the owner to stop creation
  // without replacing the immutable report key, even on warm instances.
  check(
    Buffer.isBuffer(raw) && raw.length > 0 && raw.length <= MAX_BYTES,
    'PAUSED'
  );
  let mode: unknown;
  try {
    mode = JSON.parse(raw.toString('utf8')).mode;
  } catch {
    throw new ResumeError('PAUSED');
  }
  if (mode === 'read') {
    exact(raw, ['schemaVersion', 'mode']);
    return { attempts: 0, model: null as string | null };
  }
  check(mode === 'write', 'PAUSED');
  const v = exact(raw, ['schemaVersion', 'mode', 'dailyAttempts', 'modelKey']);
  check(
    Number.isSafeInteger(v.dailyAttempts) &&
      v.dailyAttempts >= 1 &&
      v.dailyAttempts <= 5000 &&
      typeof v.modelKey === 'string' &&
      /^sk-[A-Za-z0-9_-]{16,253}$/.test(v.modelKey),
    'PAUSED'
  );
  return { attempts: v.dailyAttempts as number, model: v.modelKey as string };
}

type Prepared = ReturnType<typeof prepareShared>;
type Opened = { report: Prepared['report']; vault: Prepared['vault'] };
async function open(p: Prepared): Promise<Opened> {
  try {
    await p.report.initialize();
    return { report: p.report, vault: p.vault };
  } catch {
    if (p.report.isInitialized) await p.report.destroy().catch(() => {});
    throw new ResumeError('UNAVAILABLE');
  }
}

export function createPrivateSharedResume(
  env: NodeJS.ProcessEnv,
  sessions: SessionStore,
  entitlement: EntitlementService,
  read?: Reader,
  openReport: (p: Prepared) => Promise<Opened> = open,
  expectedCommitment: string | null = RELEASE_MATERIAL_COMMITMENT
) {
  let ready: { digest: string; value: Promise<Opened> } | undefined;
  const get = read || (key => readPrivateObject(key, client(env)));
  return async (
    req?: Pick<IncomingMessage, 'headers' | 'method'>
  ): Promise<Runtime> => {
    check(env.NODE_ENV === 'production' && sessions && entitlement, 'PAUSED');
    if (!read) roleOptions(env);
    if (req) {
      // Prevent anonymous and already-throttled requests from generating
      // authenticated OSS reads. No user content or UID enters this limiter.
      await requireOwner(req.headers, sessions);
      const token =
        req.headers.token || req.headers.authorization?.slice('Bearer '.length);
      check(typeof token === 'string', 'LOGIN');
      await rateLimit(
        sessions,
        (req.method === 'DELETE' ? 'config-delete:' : 'config:') +
          createHash('sha256').update(token).digest('hex')
      );
    }
    try {
      check(
        expectedCommitment && /^[a-f0-9]{64}$/.test(expectedCommitment),
        'PAUSED'
      );
      // Always re-read policy; no cached write permission after a failure.
      const p = policy(await get(ACTIVE_OBJECT));
      const raw = await get(MATERIAL_OBJECT);
      const digest = createHash('sha256').update(raw).digest('hex');
      check(digest === expectedCommitment, 'PAUSED');
      const m = exact(raw, ['schemaVersion', 'user', 'password', 'key']);
      // Compare in memory only against all current site environment values,
      // including old OSS AK, all injected STS fields and any future site key.
      // Never serialize, return or log those values.
      const reserved = new Set(Object.values(env).filter(Boolean));
      check(
        typeof m.user === 'string' &&
          typeof m.password === 'string' &&
          m.password.length >= 8 &&
          m.password.length <= 128 &&
          typeof m.key === 'string' &&
          !reserved.has(m.password) &&
          !reserved.has(m.key),
        'PAUSED'
      );
      if (p.model)
        check(
          p.model !== m.password && p.model !== m.key && !reserved.has(p.model),
          'PAUSED'
        );
      if (ready) check(ready.digest === digest, 'PAUSED');
      else {
        const candidate = prepareShared({
          NODE_ENV: env.NODE_ENV,
          DB_HOST: env.DB_HOST,
          DB_USER: env.DB_USER,
          DB_PASS: env.DB_PASS,
          REDIS_PASS: env.REDIS_PASS,
          LLM_API_KEY: env.LLM_API_KEY,
          RSM_POLICY: 'read',
          RSM_USER: m.user,
          RSM_PASS: m.password,
          RSM_KEY: m.key,
        });
        const value = openReport(candidate).catch(e => {
          if (ready?.digest === digest) ready = undefined;
          throw e;
        });
        ready = { digest, value };
      }
      const state = await ready.value;
      return {
        sessions,
        vault: state.vault,
        analyze: p.model ? deepSeek(p.model) : null,
        member: uid => sharedMember(entitlement, uid),
        store: new ReportStore(state.report, state.vault, {
          ...DEFAULT_LIMITS,
          dailyAttempts: p.attempts,
        }),
      };
    } catch {
      // No cause, path, response, credential, or configuration body leaves this boundary.
      throw new ResumeError('PAUSED');
    }
  };
}
