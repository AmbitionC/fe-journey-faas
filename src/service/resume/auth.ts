import { IncomingHttpHeaders } from 'http';
import { DataSource, FindOneOptions } from 'typeorm';
import { AuthMiddleware } from '../../middleware/auth';
import {
  hasValidMemberColumn,
  MembershipConfig,
} from '../../common/membership';
import { MemberEntitlementEntity } from '../../entity/memberEntitlement';
import { EntitlementService } from '../entitlement';
import { check, ResumeError } from './input';

export interface SessionStore {
  get(key: string): Promise<string | null>;
  set(
    key: string,
    value: string,
    ex: 'EX',
    ttl: number,
    nx: 'NX'
  ): Promise<any>;
  incr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<any>;
}

/** The FC entry is deliberately independent of best-effort ctx.userInfo. */
export async function requireOwner(
  headers: IncomingHttpHeaders,
  redis: SessionStore
) {
  const auth = headers.authorization;
  const token = headers.token || (auth?.startsWith('Bearer ') && auth.slice(7));
  check(
    typeof token === 'string' && /^[a-zA-Z0-9_-]{16,128}$/.test(token),
    'LOGIN'
  );
  const key = 'token:' + token;
  const session = await redis.get(key);
  check(session, 'LOGIN');
  let info: any;
  try {
    info = JSON.parse(session);
  } catch {
    throw new ResumeError('LOGIN');
  }
  check(
    typeof info?.userId === 'string' &&
      /^[A-Za-z0-9_+-]{1,64}$/.test(info.userId) &&
      !info.userId.startsWith('guest:'),
    'LOGIN'
  );
  const now = Math.floor(Date.now() / 1000);
  const max = AuthMiddleware.ABSOLUTE_MAX_AGE;
  // Existing login writes the token with a TTL. On first use the site's middleware
  // establishes an NX companion key. A failed Redis read must not grant access.
  let issued = await redis.get(key + ':iat');
  if (issued === null) {
    await redis.set(key + ':iat', String(now), 'EX', max + 7 * 86400, 'NX');
    issued = await redis.get(key + ':iat');
  }
  const iat = Number(issued);
  check(
    Number.isSafeInteger(iat) && iat > 0 && iat <= now && now - iat < max,
    'LOGIN'
  );
  return info.userId as string;
}

export async function rateLimit(redis: SessionStore, owner: string) {
  const key = 'resume:requests:' + owner + ':' + Math.floor(Date.now() / 60000);
  const count = await redis.incr(key);
  if (count === 1) await redis.expire(key, 120);
  check(count <= 60, 'BUSY');
}

/** Use the same entitlement logic and current legacy expiry as ai.ts.
 * The dedicated non-logging datasource keeps phone-based owner IDs out of SQL logs.
 */
export function membershipReader(db: DataSource, config: MembershipConfig) {
  const service = new EntitlementService();
  // isMember only needs an existence check. Keep its filters, expiry and
  // fallback logic while avoiding unrelated metadata on this private reader.
  const entitlements = db.getRepository(MemberEntitlementEntity);
  service.entModel = entitlements.extend({
    findOne: (options: FindOneOptions<MemberEntitlementEntity>) =>
      entitlements.findOne({ ...options, select: { id: true } }),
  });
  service.membershipConfig = config;
  return async (uid: string) => {
    try {
      if (await service.isMember(uid)) return true;
      const [user] = await db.query(
        'SELECT isMember,memberDate FROM `user` WHERE phoneNumber=? LIMIT 1',
        [uid]
      );
      return hasValidMemberColumn(
        Number(user?.isMember) === 1,
        user?.memberDate
      );
    } catch {
      return false;
    }
  };
}
