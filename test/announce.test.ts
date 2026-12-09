import * as assert from 'assert';
import { runAnnouncement, validateAnnounce } from '../src/mcp/announce';
import { toView } from '../src/service/notice/store';

describe('全站公告：参数校验', () => {
  it('默认 dryRun，只有显式 false 才真发', () => {
    const a = validateAnnounce({ key: 'icp-2026-12', title: 't', body: 'b' }) as any;
    assert.strictEqual(a.dryRun, true);
    const b = validateAnnounce({ key: 'icp-2026-12', title: 't', body: 'b', dryRun: false }) as any;
    assert.strictEqual(b.dryRun, false);
  });
  it('拒绝坏 key、站外链接、超范围天数', () => {
    assert.strictEqual(typeof validateAnnounce({ key: 'A B', title: 't', body: 'b' }), 'string');
    assert.strictEqual(typeof validateAnnounce({ key: 'ok-key', title: 't', body: 'b', grantDays: 99 }), 'string');
    const v = validateAnnounce({ key: 'ok-key', title: 't', body: 'b', link: '//evil.com' }) as any;
    assert.strictEqual(v.link, '');
  });
  it('公告的来源标签是「公告」，会员版挂在会员下', () => {
    assert.strictEqual(toView({ kind: 'announce', cnt: 1, text: 'x' }).sourceLabel, '公告');
    assert.strictEqual(toView({ kind: 'announce_member', cnt: 1, text: 'y' }).sourceLabel, '会员');
    assert.strictEqual(toView({ kind: 'announce', cnt: 1, text: 'x' }).title, 'x');
  });
});

/** 对着真 MySQL：分人群发、会员顺延、重跑幂等。本地没有库时整组跳过。 */
describe('全站公告（真 MySQL）', function () {
  this.timeout(60000);
  let conn: any;
  let q: (sql: string, params?: any[]) => Promise<any>;
  const dbName = `announce_test_${Date.now()}`;
  const ACTIVE = '13800000011'; // 会员还有效
  const LAPSED = '13800000012'; // 12/03 到期（停用期间）
  const OLD = '13800000013'; // 11 月就到期了
  const SKILL = '13800000014'; // Skill 会员（mcp_account）
  const FREE = '13800000015'; // 从没开过

  before(async function () {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const mysql = require('mysql2/promise');
      conn = await mysql.createConnection({
        host: process.env.DB_HOST || '127.0.0.1',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASS ?? '',
        connectTimeout: 3000,
        dateStrings: true,
      });
      await conn.query(`CREATE DATABASE \`${dbName}\` DEFAULT CHARSET utf8mb4`);
      await conn.query(`USE \`${dbName}\``);
    } catch {
      this.skip();
    }
    q = async (sql, params) => {
      const [rows] = await conn.query(sql, params);
      return rows;
    };
    await q('CREATE TABLE `user` (id INT AUTO_INCREMENT PRIMARY KEY, phoneNumber VARCHAR(32))');
    await q(
      'CREATE TABLE member_entitlement (id INT AUTO_INCREMENT PRIMARY KEY, userId VARCHAR(64), source VARCHAR(32), startAt DATETIME, expireAt DATETIME, meta TEXT)'
    );
    await q(
      'CREATE TABLE mcp_account (user_id VARCHAR(64) PRIMARY KEY, tier VARCHAR(16), tier_expire_at DATETIME NULL)'
    );
    for (const p of [ACTIVE, LAPSED, OLD, SKILL, FREE])
      await q('INSERT INTO `user` (phoneNumber) VALUES (?)', [p]);
    await q(
      "INSERT INTO member_entitlement (userId, source, startAt, expireAt) VALUES (?, 'purchase', NOW(), DATE_ADD(NOW(), INTERVAL 10 DAY))",
      [ACTIVE]
    );
    await q(
      "INSERT INTO member_entitlement (userId, source, startAt, expireAt) VALUES (?, 'trial', '2026-11-19', '2026-12-03 12:00:00')",
      [LAPSED]
    );
    await q(
      "INSERT INTO member_entitlement (userId, source, startAt, expireAt) VALUES (?, 'purchase', '2026-10-01', '2026-11-01')",
      [OLD]
    );
    await q(
      "INSERT INTO mcp_account (user_id, tier, tier_expire_at) VALUES (?, 'member', DATE_ADD(NOW(), INTERVAL 20 DAY))",
      [SKILL]
    );
  });

  after(async () => {
    if (conn) {
      await conn.query(`DROP DATABASE IF EXISTS \`${dbName}\``).catch(() => {});
      await conn.end().catch(() => {});
    }
  });

  const input = {
    key: 'icp-test',
    title: '普通版',
    body: '原因说明',
    link: '/',
    memberTitle: '会员版',
    memberBody: '原因说明 + 已延长 7 天',
    memberLink: '/membership',
    grantDays: 7,
    memberSince: '2026-12-01',
  };

  it('dryRun 只数人，不写任何东西', async () => {
    const r = await runAnnouncement(q, { ...input, dryRun: true });
    assert.deepStrictEqual([r.users, r.members, r.noticesSent, r.granted], [5, 3, 0, 0]);
    const n = await q('SELECT COUNT(*) AS c FROM user_notice');
    assert.strictEqual(Number(n[0].c), 0);
  });

  it('全员一条；会员（含停用期间到期的）发会员版并顺延 7 天，老会员不算', async () => {
    const before = await q('SELECT MAX(expireAt) AS e FROM member_entitlement WHERE userId = ?', [ACTIVE]);
    const r = await runAnnouncement(q, { ...input, dryRun: false });
    assert.deepStrictEqual([r.noticesSent, r.granted], [5, 3]);
    const kinds = await q('SELECT user_id, kind, text FROM user_notice ORDER BY user_id');
    const byUser = Object.fromEntries(kinds.map((k: any) => [k.user_id, k.kind]));
    assert.strictEqual(byUser[ACTIVE], 'announce_member');
    assert.strictEqual(byUser[LAPSED], 'announce_member');
    assert.strictEqual(byUser[SKILL], 'announce_member');
    assert.strictEqual(byUser[OLD], 'announce');
    assert.strictEqual(byUser[FREE], 'announce');
    // 有效会员从原到期日顺延 7 天
    const after = await q(
      "SELECT expireAt AS e FROM member_entitlement WHERE userId = ? AND source = 'compensation'",
      [ACTIVE]
    );
    const diff = new Date(after[0].e).getTime() - new Date(before[0].e).getTime();
    assert.ok(Math.abs(diff - 7 * 86400000) < 5000, `顺延了 ${diff}ms`);
    // Skill 会员从 mcp_account 的到期日顺延
    const sk = await q(
      "SELECT DATEDIFF(expireAt, NOW()) AS d FROM member_entitlement WHERE userId = ? AND source = 'compensation'",
      [SKILL]
    );
    assert.ok(Number(sk[0].d) >= 26 && Number(sk[0].d) <= 27);
    // 已过期的从现在起 7 天
    const lp = await q(
      "SELECT DATEDIFF(expireAt, NOW()) AS d FROM member_entitlement WHERE userId = ? AND source = 'compensation'",
      [LAPSED]
    );
    assert.ok(Number(lp[0].d) >= 6 && Number(lp[0].d) <= 7);
  });

  it('同一个 key 重跑：不重复发消息，不重复送天数', async () => {
    const r = await runAnnouncement(q, { ...input, dryRun: false });
    assert.deepStrictEqual([r.noticesSent, r.granted, r.skipped], [0, 0, 5]);
    const c = await q("SELECT COUNT(*) AS c FROM member_entitlement WHERE source = 'compensation'");
    assert.strictEqual(Number(c[0].c), 3);
  });
});
