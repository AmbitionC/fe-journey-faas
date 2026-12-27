import { randomBytes } from 'crypto';
import { RedisService } from '@midwayjs/redis';
import { DraftError, scopeOf, sha } from './model';

const today = () =>
  new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
const key = (token: string) => 'xhs:writer:' + sha(token);
const expired = () => new DraftError('本次入库授权已失效', 401);
const denied = () => new DraftError('本次授权仅限当日定时草稿', 403);

// Delegation is short lived, never renewed, and unusable as a site login.
// Do not copy the administrator's token into the record or the job directory.
export async function issueWriter(redis: RedisService, actor: string) {
  const token = 'xdw_' + randomBytes(32).toString('hex');
  const day = today(),
    ttl = 1800,
    expires = Date.now() + ttl * 1000;
  await redis.set(
    key(token),
    JSON.stringify({ actor, day, expires }),
    'EX',
    ttl
  );
  return { token, day, expires };
}
export async function writerActor(
  redis: RedisService,
  token: string,
  operation: string,
  input: any
) {
  if (!/^xdw_[a-f0-9]{64}$/.test(token)) throw expired();
  const record = JSON.parse((await redis.get(key(token))) || 'null');
  if (
    !record?.actor ||
    !Number.isFinite(record.expires) ||
    record.expires <= Date.now() ||
    record.day !== today()
  )
    throw expired();
  const allowed =
    operation === 'detail' ||
    operation === 'image' ||
    (operation === 'upload' && input?.mode === 'daily') ||
    (operation === 'command' &&
      (input?.action === 'verify' ||
        input?.action === 'failed' ||
        (input?.action === 'daily' &&
          input.edition &&
          !input.sources?.length)));
  if (
    !allowed ||
    !input ||
    input.day !== record.day ||
    scopeOf(input).slot !== 1
  )
    throw denied();
  return String(record.actor);
}
export function protectedSlot(row: any) {
  return (
    row.origin === 'manual' ||
    row.status === 'published' ||
    !!row.reviewed ||
    (row.hasCopy && !row.edition)
  );
}
export function writerView(row: any) {
  if (protectedSlot(row)) return { protected: true, revision: row.revision };
  const {
    day,
    channel,
    slot,
    revision,
    origin,
    edition,
    status,
    expected,
    ready,
    hasCopy,
    failureCode,
    images,
  } = row;
  return {
    day,
    channel,
    slot,
    revision,
    origin,
    edition,
    status,
    expected,
    ready,
    hasCopy,
    failureCode,
    images,
  };
}
