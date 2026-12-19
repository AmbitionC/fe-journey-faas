import type { QueryFn } from './store';
import { NoticeStore } from '../service/notice/store';

/**
 * 全站公告（管理员一次性群发到消息中心），可顺带给会员补偿天数。
 *
 * 2026-12-09 owner：备案期间（12/01–12/09）域名停解析，给所有用户发站内信说明原因，
 * 会员另外自动送一周。做成通用的：以后停机补偿、重要变更都走这里。
 *
 * - 所有注册用户（user.phoneNumber）都收一条；会员收的是「会员版」文案，非会员收「普通版」。
 * - 「会员」= 会员到期日在 memberSince 之后（当前有效，或在受影响期间内到期的），
 *   member_entitlement（含试用、邀请、购买、赠送）与 Skill 会员（mcp_account）两边都算。
 * - 补偿写 member_entitlement（source=compensation），从当前到期日（两边取较晚者）顺延。
 *   发放时已经过期的人不从现在算（人没回来天数就白白过期了，owner 2026-12-09）：
 *   写一条待生效（source=compensation_pending），等他下次登录 / 打开铃铛时由
 *   EntitlementService.activatePending 从那天起算。这批人收 pendingTitle/pendingBody 文案。
 * - 幂等：同一个 key 重跑不会重复发消息、不会重复送天数（中途超时可以直接再调一次）。
 * - dryRun 只返回人数，不写任何东西。
 */

const DAY_MS = 86400 * 1000;
const BATCH = 300;

export interface AnnounceInput {
  /** 本次公告的唯一标识，幂等用，如 icp-2026-12 */
  key: string;
  title: string;
  body: string;
  link?: string;
  memberTitle?: string;
  memberBody?: string;
  memberLink?: string;
  /** 已过期会员（补偿下次登录才生效）的文案；缺省用会员版 */
  pendingTitle?: string;
  pendingBody?: string;
  /** 会员补偿天数；0 = 不送 */
  grantDays?: number;
  /** 会员到期日在此之后才算会员（YYYY-MM-DD）；缺省 = 现在仍有效 */
  memberSince?: string;
  dryRun?: boolean;
}

export interface AnnounceResult {
  users: number;
  members: number;
  noticesSent: number;
  granted: number;
  /** 其中已过期、等下次登录才生效的人数 */
  deferred: number;
  skipped: number;
  dryRun: boolean;
}

export function validateAnnounce(d: any): AnnounceInput | string {
  const key = String(d?.key || '').trim();
  if (!/^[a-z0-9-]{3,40}$/.test(key)) return 'key 需为 3~40 位小写字母、数字或短横线';
  const title = String(d?.title || '').trim();
  const body = String(d?.body || '').trim();
  if (!title || !body) return '需要 title 与 body';
  const grantDays = Math.trunc(Number(d?.grantDays || 0));
  if (!(grantDays >= 0 && grantDays <= 31)) return 'grantDays 需在 0~31';
  const since = d?.memberSince ? String(d.memberSince) : undefined;
  if (since && !/^\d{4}-\d{2}-\d{2}$/.test(since)) return 'memberSince 格式 YYYY-MM-DD';
  const link = (v: any) => {
    const s = String(v || '');
    return s.startsWith('/') && !s.startsWith('//') ? s : '';
  };
  return {
    key,
    title: title.slice(0, 200),
    body: body.slice(0, 200),
    link: link(d.link),
    memberTitle: d.memberTitle ? String(d.memberTitle).trim().slice(0, 200) : undefined,
    memberBody: d.memberBody ? String(d.memberBody).trim().slice(0, 200) : undefined,
    memberLink: link(d.memberLink),
    pendingTitle: d.pendingTitle ? String(d.pendingTitle).trim().slice(0, 200) : undefined,
    pendingBody: d.pendingBody ? String(d.pendingBody).trim().slice(0, 200) : undefined,
    grantDays,
    memberSince: since,
    dryRun: d?.dryRun !== false && d?.dryRun !== 'false',
  };
}

function toDate(raw: any): Date | null {
  if (!raw) return null;
  // 与 referral.ts 同一写法（驱动返回 Date，按连接时区解析）
  const d = raw instanceof Date ? raw : new Date(String(raw));
  return Number.isFinite(d.getTime()) ? d : null;
}

export async function runAnnouncement(
  q: QueryFn,
  input: AnnounceInput
): Promise<AnnounceResult> {
  const store = new NoticeStore(q);
  await store.ensureSchema();
  const since = input.memberSince ? `${input.memberSince} 00:00:00` : null;
  const users = ((await q(
    "SELECT DISTINCT phoneNumber AS id FROM `user` WHERE phoneNumber IS NOT NULL AND phoneNumber <> ''"
  )) as any[]).map(r => String(r.id));

  const memberSet = new Set<string>();
  const entRows = (await q(
    since
      ? 'SELECT DISTINCT userId AS id FROM member_entitlement WHERE expireAt >= ?'
      : 'SELECT DISTINCT userId AS id FROM member_entitlement WHERE expireAt > NOW()',
    since ? [since] : []
  ).catch(() => [])) as any[];
  entRows.forEach(r => memberSet.add(String(r.id)));
  const skillRows = (await q(
    "SELECT user_id AS id FROM mcp_account WHERE tier IN ('member','starter','pro') AND tier_expire_at IS NOT NULL AND " +
      (since ? 'tier_expire_at >= ?' : 'tier_expire_at > NOW()'),
    since ? [since] : []
  ).catch(() => [])) as any[];
  skillRows.forEach(r => memberSet.add(String(r.id)));
  const userSet = new Set(users);
  // 只给还在 user 表里的人（注销的不发）
  const members = [...memberSet].filter(id => userSet.has(id));

  const result: AnnounceResult = {
    users: users.length,
    members: members.length,
    noticesSent: 0,
    granted: 0,
    deferred: 0,
    skipped: 0,
    dryRun: !!input.dryRun,
  };
  if (input.dryRun) return result;

  const groupKey = `announce:${input.key}`;
  const already = new Set(
    ((await q('SELECT DISTINCT user_id AS id FROM user_notice WHERE group_key = ?', [
      groupKey,
    ])) as any[]).map(r => String(r.id))
  );
  const isMember = new Set(members);
  const pending = new Set<string>();

  // 1) 会员补偿（先送天数再发消息：消息里说「已延长」时要已经延长了）
  if (input.grantDays && input.grantDays > 0) {
    const ref = `announce:${input.key}`;
    const done = new Set(
      ((await q(
        // meta 在线上是 JSON 列（序列化后冒号后带空格），不能用 LIKE 匹配
        "SELECT DISTINCT userId AS id FROM member_entitlement WHERE source LIKE 'compensation%' AND JSON_UNQUOTE(JSON_EXTRACT(meta, '$.ref')) = ?",
        [ref]
      ).catch(() => [])) as any[]).map(r => String(r.id))
    );
    for (const userId of members) {
      if (done.has(userId)) continue;
      const [ent, skill] = await Promise.all([
        q('SELECT MAX(expireAt) AS e FROM member_entitlement WHERE userId = ?', [userId]),
        q(
          "SELECT tier_expire_at AS e FROM mcp_account WHERE user_id = ? AND tier IN ('member','starter','pro') AND tier_expire_at IS NOT NULL LIMIT 1",
          [userId]
        ).catch(() => []),
      ]);
      const now = new Date();
      let base = now;
      for (const raw of [(ent as any[])?.[0]?.e, (skill as any[])?.[0]?.e]) {
        const d = toDate(raw);
        if (d && d > base) base = d;
      }
      if (base === now) {
        // 已过期：先记下，等他回来那天再生效（expireAt = 现在，不算有效会员）
        await q(
          'INSERT INTO member_entitlement (userId, source, startAt, expireAt, meta) VALUES (?, ?, ?, ?, ?)',
          [userId, 'compensation_pending', now, now, JSON.stringify({ ref, days: input.grantDays })]
        );
        pending.add(userId);
        result.deferred++;
      } else {
        const expireAt = new Date(base.getTime() + input.grantDays * DAY_MS);
        await q(
          'INSERT INTO member_entitlement (userId, source, startAt, expireAt, meta) VALUES (?, ?, ?, ?, ?)',
          [userId, 'compensation', now, expireAt, JSON.stringify({ ref, days: input.grantDays })]
        );
      }
      result.granted++;
    }
  }

  // 2) 消息：分批插入，已经发过的跳过
  const rows: any[][] = [];
  for (const userId of users) {
    if (already.has(userId)) {
      result.skipped++;
      continue;
    }
    const m = isMember.has(userId) && !!input.memberTitle;
    const p = m && pending.has(userId);
    rows.push([
      userId,
      'system',
      m ? 'announce_member' : 'announce',
      groupKey,
      p ? input.pendingTitle || input.memberTitle : m ? input.memberTitle : input.title,
      p
        ? input.pendingBody || input.memberBody || input.body
        : m
        ? input.memberBody || input.body
        : input.body,
      m ? input.memberLink || input.link || '' : input.link || '',
    ]);
  }
  for (let i = 0; i < rows.length; i += BATCH) {
    const chunk = rows.slice(i, i + BATCH);
    await q(
      `INSERT INTO user_notice (user_id, category, kind, group_key, text, excerpt, link) VALUES ${chunk
        .map(() => '(?, ?, ?, ?, ?, ?, ?)')
        .join(', ')}`,
      chunk.flat()
    );
    result.noticesSent += chunk.length;
  }
  return result;
}

/**
 * 把某次公告里「从发放当天算」的已过期会员补偿改成待生效（2026-12-09 第一次发 icp-2026-12 时还没有待生效逻辑）。
 * 认法：这一行的 expireAt - startAt 恰好等于补偿天数（说明当时没有可顺延的到期日）且还没被重新激活过。
 * 同时把这些人那条消息换成待生效文案。可重复调用。
 */
export async function deferLapsed(
  q: QueryFn,
  opts: { key: string; title?: string; body?: string; dryRun?: boolean }
): Promise<{ users: string[]; changed: number }> {
  const ref = `announce:${opts.key}`;
  const rows = (await q(
    `SELECT id, userId FROM member_entitlement
     WHERE source = 'compensation' AND JSON_UNQUOTE(JSON_EXTRACT(meta, '$.ref')) = ?
       AND JSON_EXTRACT(meta, '$.activatedAt') IS NULL
       AND ABS(TIMESTAMPDIFF(SECOND, startAt, expireAt) - CAST(JSON_UNQUOTE(JSON_EXTRACT(meta, '$.days')) AS SIGNED) * 86400) < 120`,
    [ref]
  )) as any[];
  const users = rows.map(r => String(r.userId));
  if (opts.dryRun || !rows.length) return { users, changed: 0 };
  for (const r of rows) {
    await q(
      "UPDATE member_entitlement SET source = 'compensation_pending', expireAt = startAt WHERE id = ? AND source = 'compensation'",
      [r.id]
    );
  }
  if (opts.title || opts.body) {
    for (const u of users) {
      await q(
        'UPDATE user_notice SET text = IF(? = \'\', text, ?), excerpt = IF(? = \'\', excerpt, ?) WHERE user_id = ? AND group_key = ?',
        [opts.title || '', opts.title || '', opts.body || '', opts.body || '', u, ref]
      );
    }
  }
  return { users, changed: rows.length };
}
