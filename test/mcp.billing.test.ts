import * as assert from 'assert';
import { BillingStore, internalUserIds, notInternal, findSku, findSellableSku, effectiveTier, toolCost, SKUS, phasePrice, currentPhase, PAY_TEST_SKU, TRIAL_POINTS, TRIAL_DAYS, MEMBER_MONTHLY_POINTS } from '../src/mcp/billing';
import { McpStore } from '../src/mcp/store';

/**
 * 计费 SQL 必须对着真 MySQL 测（扣点原子性、懒发放、订单幂等都在 SQL 里）。
 * CI（test.yml）有 MySQL 服务；本地没有库时整组跳过。
 * 每次跑建一个独立临时库，跑完删掉，不碰 fe-journey 业务表。
 */
describe('MCP 计费（真 MySQL）', function () {
  this.timeout(30000);
  let conn: any;
  let q: (sql: string, params?: any[]) => Promise<any>;
  const dbName = `mcp_billing_test_${Date.now()}`;

  before(async function () {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const mysql = require('mysql2/promise');
      conn = await mysql.createConnection({
        host: process.env.MCP_TEST_DB_HOST || process.env.DB_HOST || '127.0.0.1',
        user: process.env.MCP_TEST_DB_USER || process.env.DB_USER || 'root',
        password: process.env.MCP_TEST_DB_PASS ?? process.env.DB_PASS ?? '',
        connectTimeout: 3000,
        dateStrings: true,
      });
      await conn.query(`CREATE DATABASE \`${dbName}\``);
      await conn.query(`USE \`${dbName}\``);
    } catch {
      this.skip();
    }
    q = async (sql, params) => {
      const [rows] = await conn.query(sql, params);
      return rows;
    };
  });

  after(async () => {
    if (conn) {
      await conn.query(`DROP DATABASE IF EXISTS \`${dbName}\``).catch(() => {});
      await conn.end().catch(() => {});
    }
  });

  it('开通送体验点且只送一次', async () => {
    const b = new BillingStore(q);
    const r1 = await b.activate('u1');
    const r2 = await b.activate('u1');
    assert.strictEqual(r1.created, true);
    assert.strictEqual(r2.created, false);
    assert.strictEqual((await b.getAccount('u1'))!.points, TRIAL_POINTS);
    assert.strictEqual(effectiveTier(await b.getAccount('u1')), 'free');
  });

  it('扣点原子：余额不足不扣、返回 null；退点恢复', async () => {
    const b = new BillingStore(q);
    await b.activate('u2');
    assert.strictEqual(await b.charge('u2', 30, 'x'), TRIAL_POINTS - 30);
    assert.strictEqual(await b.charge('u2', TRIAL_POINTS, 'x'), null);
    assert.strictEqual((await b.getAccount('u2'))!.points, TRIAL_POINTS - 30);
    await b.refund('u2', 30, 'x');
    assert.strictEqual((await b.getAccount('u2'))!.points, TRIAL_POINTS);
  });

  it('历史序列当天已付判定：扣过算已付，退点后不算，别的工具不算', async () => {
    const b = new BillingStore(q);
    await b.activate('pd1');
    assert.strictEqual(await b.paidToday('pd1', 'fear_series'), false);
    await b.charge('pd1', 2, 'fear_series');
    assert.strictEqual(await b.paidToday('pd1', 'fear_series'), true);
    assert.strictEqual(await b.paidToday('pd1', 'bias_series'), false);
    await b.refund('pd1', 2, 'fear_series');
    assert.strictEqual(await b.paidToday('pd1', 'fear_series'), false);
    // 昨天的扣点不算今天已付
    await q("INSERT INTO mcp_points_ledger (user_id, delta, reason, ref, created_at) VALUES ('pd1', -2, 'call', 'macro_series', DATE_SUB(CURDATE(), INTERVAL 1 SECOND))");
    assert.strictEqual(await b.paidToday('pd1', 'macro_series'), false);
  });

  it('体验点：开通记到期时间；先扣体验点；到期只清体验点、入流水，买的点保留', async () => {
    const b = new BillingStore(q);
    await b.activate('tr1');
    let a = (await b.getAccount('tr1'))!;
    assert.strictEqual(a.trial_points, TRIAL_POINTS);
    assert.ok(a.trial_expire_at);
    const days = (await q("SELECT DATEDIFF(trial_expire_at, NOW()) d FROM mcp_account WHERE user_id = 'tr1'"))[0].d;
    assert.strictEqual(Number(days), TRIAL_DAYS);
    await b.addPoints('tr1', 100, 'pack', 'MJX', '加油包');
    await b.charge('tr1', 30, 'fear_series');
    a = (await b.getAccount('tr1'))!;
    assert.strictEqual(a.points, TRIAL_POINTS + 100 - 30);
    assert.strictEqual(a.trial_points, TRIAL_POINTS - 30);
    // 退点在体验期内回到体验桶
    await b.refund('tr1', 30, 'fear_series');
    assert.strictEqual((await b.getAccount('tr1'))!.trial_points, TRIAL_POINTS);
    await b.charge('tr1', 30, 'fear_series');
    // 拨到过期
    await q("UPDATE mcp_account SET trial_expire_at = DATE_SUB(NOW(), INTERVAL 1 SECOND) WHERE user_id = 'tr1'");
    a = (await b.getAccount('tr1'))!;
    assert.strictEqual(a.points, 100);
    assert.strictEqual(a.trial_points, 0);
    assert.strictEqual(a.trial_expire_at, null);
    const exp = await q("SELECT delta FROM mcp_points_ledger WHERE user_id = 'tr1' AND reason = 'trial_expire'");
    assert.deepStrictEqual(exp.map((r: any) => Number(r.delta)), [-(TRIAL_POINTS - 30)]);
    // 再读不重复清
    await b.getAccount('tr1');
    assert.strictEqual((await q("SELECT COUNT(*) n FROM mcp_points_ledger WHERE user_id = 'tr1' AND reason = 'trial_expire'"))[0].n, 1);
  });

  it('体验点到期后扣点：只剩体验点的账户直接不足', async () => {
    const b = new BillingStore(q);
    await b.activate('tr2');
    await q("UPDATE mcp_account SET trial_expire_at = DATE_SUB(NOW(), INTERVAL 1 SECOND) WHERE user_id = 'tr2'");
    assert.strictEqual(await b.charge('tr2', 5, 'market_snapshot'), null);
    assert.strictEqual((await b.getAccount('tr2'))!.points, 0);
  });

  it('体验性质的加点并入体验桶：有未到期体验期沿用，没有则从现在起算', async () => {
    const b = new BillingStore(q);
    await b.activate('tr3');
    const before = (await q("SELECT trial_expire_at t FROM mcp_account WHERE user_id = 'tr3'"))[0].t;
    await b.addTrialPoints('tr3', 30, 'referral', 'CODE', '好友邀请注册奖励');
    let r = (await q("SELECT points, trial_points, trial_expire_at t FROM mcp_account WHERE user_id = 'tr3'"))[0];
    assert.strictEqual(Number(r.trial_points), TRIAL_POINTS + 30);
    assert.strictEqual(String(r.t), String(before));
    await b.addTrialPoints('tr4', 30, 'referral', 'CODE', '邀请好友注册奖励');
    r = (await q("SELECT points, trial_points, DATEDIFF(trial_expire_at, NOW()) d FROM mcp_account WHERE user_id = 'tr4'"))[0];
    assert.strictEqual(Number(r.points), 30);
    assert.strictEqual(Number(r.trial_points), 30);
    assert.strictEqual(Number(r.d), TRIAL_DAYS);
  });

  it('并发扣点不会扣成负数', async () => {
    const b = new BillingStore(q);
    await b.activate('u3');
    const results = await Promise.all(Array.from({ length: 8 }, () => b.charge('u3', 15, 'x')));
    assert.strictEqual(results.filter(r => r !== null).length, Math.min(8, Math.floor(TRIAL_POINTS / 15)));
    assert.strictEqual((await b.getAccount('u3'))!.points, TRIAL_POINTS - 15 * Math.min(8, Math.floor(TRIAL_POINTS / 15)));
  });

  it('订单：复用未完成单 → 自报 → 确认发货 → 重复确认不重复发点', async () => {
    const b = new BillingStore(q);
    const sku = findSku('member_month')!;
    const o1 = await b.createOrder('u4', sku, phasePrice(sku, 'half'));
    const o2 = await b.createOrder('u4', sku, phasePrice(sku, 'half'));
    assert.strictEqual(o2.order_no, o1.order_no);
    // 跨阶段调价后不复用旧价格的待付款单
    const o3 = await b.createOrder('u4', sku, sku.listCents);
    assert.notStrictEqual(o3.order_no, o1.order_no);
    assert.strictEqual(Number(o3.amount_cents), sku.listCents);
    assert.strictEqual(await b.reportPaid(o1.order_no, 'someone_else'), false);
    assert.strictEqual(await b.reportPaid(o1.order_no, 'u4'), true);
    assert.strictEqual(await b.fulfill(o1.order_no, 'admin'), 'ok');
    assert.strictEqual(await b.fulfill(o1.order_no, 'admin'), 'already');
    const a = (await b.getAccount('u4'))!;
    assert.strictEqual(a.points, MEMBER_MONTHLY_POINTS);
    assert.strictEqual(effectiveTier(a), 'member');
    assert.strictEqual(a.monthly_points, MEMBER_MONTHLY_POINTS);
  });

  it('会员续费顺延到期日、不立刻加点；旧版入门/Pro 账户与订单按会员处理', async () => {
    const b = new BillingStore(q);
    await b.applyPlan('u5', findSku('member_month')!, 'o1');
    const before = (await b.getAccount('u5'))!;
    await b.applyPlan('u5', findSku('member_year')!, 'o2');
    const after = (await b.getAccount('u5'))!;
    assert.strictEqual(after.points, before.points);
    assert.ok(after.tier_expire_at! > before.tier_expire_at!);
    // 存量的 pro 档账户：仍是会员，续会员卡走顺延而不是重开
    await q("UPDATE mcp_account SET tier = 'pro' WHERE user_id = 'u5'");
    assert.strictEqual(effectiveTier((await b.getAccount('u5'))!), 'member');
    await b.applyPlan('u5', findSku('member_month')!, 'o3');
    assert.strictEqual((await b.getAccount('u5'))!.points, before.points);
    // 改版前下的 Pro 月卡订单：按当时的 1200 点发货，档位记会员
    const legacy = findSku('pro_month')!;
    assert.strictEqual(legacy.tier, 'member');
    await b.applyPlan('u5b', legacy, 'o4');
    const lb = (await b.getAccount('u5b'))!;
    assert.deepStrictEqual([effectiveTier(lb), lb.points], ['member', 1200]);
  });

  it('会员月度点懒发放：到期前每满一月补一次', async () => {
    const b = new BillingStore(q);
    await b.applyPlan('u6', findSku('member_year')!, 'o');
    await q("UPDATE mcp_account SET next_grant_at = DATE_SUB(NOW(), INTERVAL 45 DAY) WHERE user_id = 'u6'");
    const a = (await b.getAccount('u6'))!;
    // 首月 + 补发两次（-45 天、-15 天）
    assert.strictEqual(a.points, MEMBER_MONTHLY_POINTS * 3);
    const again = (await b.getAccount('u6'))!;
    assert.strictEqual(again.points, MEMBER_MONTHLY_POINTS * 3);
  });

  it('会员过期后按体验档处理，余额照常可用', async () => {
    const b = new BillingStore(q);
    await b.applyPlan('u7', findSku('member_month')!, 'o');
    await q("UPDATE mcp_account SET tier_expire_at = DATE_SUB(NOW(), INTERVAL 1 DAY), next_grant_at = DATE_SUB(NOW(), INTERVAL 1 DAY) WHERE user_id = 'u7'");
    const a = (await b.getAccount('u7'))!;
    assert.strictEqual(effectiveTier(a), 'free');
    assert.strictEqual(a.points, MEMBER_MONTHLY_POINTS); // 月卡：下次发放日 = 到期日，过期后不再补发
    assert.strictEqual(await b.charge('u7', 2, 'x'), MEMBER_MONTHLY_POINTS - 2);
  });

  it('加油包加点；驳回的订单不能再确认；看板统计已确认收入', async () => {
    const b = new BillingStore(q);
    const pack = findSku('pack_500')!;
    const o = await b.createOrder('u8', pack, phasePrice(pack, 'half'));
    await b.reportPaid(o.order_no, 'u8');
    assert.strictEqual(await b.fulfill(o.order_no, 'admin'), 'ok');
    assert.strictEqual((await b.getAccount('u8'))!.points, 500);
    const bad = await b.createOrder('u8', findSku('pack_100')!, 500);
    assert.strictEqual(await b.reject(bad.order_no, 'admin', '未收到款'), true);
    assert.strictEqual(await b.fulfill(bad.order_no, 'admin'), 'already');
    const s = await b.stats(30);
    assert.ok(s.revenue.windowCents >= phasePrice(pack, 'half'));
    assert.ok(s.users.total >= 1);
    // 失败退点要从热门工具的点数里扣掉（u2 扣 30 后退回 30）
    const x = s.topTools.find((t: any) => t.tool === 'x');
    assert.ok(Number(x.failed) >= 1);
    const charged = await q("SELECT SUM(-delta) n FROM mcp_points_ledger WHERE reason = 'call' AND ref = 'x'");
    assert.strictEqual(Number(x.points), Number(charged[0].n) - 30);
  });

  it('标为内部测试单：已到账的单不再计入营收，原状态留在备注里', async () => {
    const b = new BillingStore(q);
    const plan = findSku('member_month')!;
    const before = (await b.stats(30)).revenue;
    const o = await b.createOrder('u_owner_test', plan, phasePrice(plan, 'half'));
    await b.reportPaid(o.order_no, 'u_owner_test');
    assert.strictEqual(await b.fulfill(o.order_no, 'admin'), 'ok');
    const mid = (await b.stats(30)).revenue;
    assert.strictEqual(mid.windowOrders, before.windowOrders + 1);
    assert.strictEqual(await b.markTest(o.order_no, 'admin', '自测'), true);
    assert.strictEqual(await b.markTest(o.order_no, 'admin'), false); // 已是测试单
    assert.strictEqual(await b.markTest('NO_SUCH_ORDER', 'admin'), false);
    const after = (await b.stats(30)).revenue;
    assert.strictEqual(after.windowOrders, before.windowOrders);
    assert.strictEqual(after.windowCents, before.windowCents);
    const [row] = await q('SELECT status, note FROM mcp_order WHERE order_no = ?', [o.order_no]);
    assert.strictEqual(row.status, 'test');
    assert.strictEqual(row.note, 'test(was paid): 自测');
    // 测试单不能再被确认发放
    assert.strictEqual(await b.fulfill(o.order_no, 'admin'), 'already');
  });

  it('微信自报单：展示收款码后计时；没到账收回会员与点数并发站内信；申诉核实后恢复', async () => {
    const b = new BillingStore(q);
    const plan = findSku('member_month')!;
    const o = await b.createOrder('uw', plan, phasePrice(plan, 'half'));
    await b.markQrShown(o.order_no);
    assert.ok((await b.secondsSinceQr(o.order_no)) < 5);
    await b.reportPaid(o.order_no, 'uw');
    assert.strictEqual(await b.fulfill(o.order_no, 'wechat:self_report'), 'ok');
    const granted = await b.getAccount('uw');
    assert.strictEqual(effectiveTier(granted), 'member');
    assert.strictEqual(granted!.points, MEMBER_MONTHLY_POINTS);
    // 支付宝到账单不能收回
    const ali = await b.createOrder('uw', findSku('pack_100')!, 500);
    await b.fulfill(ali.order_no, 'alipay:T9');
    assert.strictEqual(await b.revokeSelfReported(ali.order_no, 'admin'), 'not_revocable');
    assert.strictEqual(await b.revokeSelfReported(o.order_no, 'admin'), 'ok');
    assert.strictEqual(await b.revokeSelfReported(o.order_no, 'admin'), 'not_revocable');
    const after = await b.getAccount('uw');
    assert.strictEqual(effectiveTier(after), 'free');
    assert.strictEqual(after!.points, 100); // 只剩支付宝那单的加油包
    assert.strictEqual((await b.getOrder(o.order_no)).status, 'revoked');
    await b.addNotice('uw', '订单未到账，权益已收回', 'x', o.order_no);
    // 同时进 Agent Journey 顶栏铃铛
    const bell = await q("SELECT kind, text FROM user_notice WHERE user_id = 'uw'");
    assert.deepStrictEqual([bell.length, bell[0].kind, bell[0].text], [1, 'order_revoked', '订单未到账，权益已收回']);
    const ns = await b.unreadNotices('uw');
    assert.strictEqual(ns.length, 1);
    await b.readNotice('uw', Number(ns[0].id));
    assert.strictEqual((await b.unreadNotices('uw')).length, 0);
    assert.strictEqual(await b.markAppeal(o.order_no, 'uw'), true);
    assert.strictEqual(await b.markAppeal(o.order_no, 'uw'), false);
    assert.strictEqual(await b.restoreRevoked(o.order_no, 'admin'), true);
    const back = await b.getAccount('uw');
    assert.strictEqual(effectiveTier(back), 'member');
    assert.strictEqual(back!.points, 100 + MEMBER_MONTHLY_POINTS);
  });

  it('内部账号（GROWTH_INTERNAL_USER_IDS）的订单与账户不进经营看板', async () => {
    const b = new BillingStore(q);
    const prev = process.env.GROWTH_INTERNAL_USER_IDS;
    process.env.GROWTH_INTERNAL_USER_IDS = ' 13900007777 , ';
    try {
      // 临时库没有 user 表：只用环境变量那份，不报错
      assert.deepStrictEqual(await internalUserIds(q), ['13900007777']);
      const before = await b.stats(30);
      const plan = findSku('member_month')!;
      const o = await b.createOrder('13900007777', plan, phasePrice(plan, 'half'));
      assert.strictEqual(await b.fulfill(o.order_no, 'alipay:T'), 'ok');
      const after = await b.stats(30);
      assert.strictEqual(after.revenue.windowOrders, before.revenue.windowOrders);
      assert.strictEqual(after.revenue.monthCents, before.revenue.monthCents);
      assert.strictEqual(after.users.total, before.users.total);
      assert.strictEqual(after.users.paying, before.users.paying);
    } finally {
      if (prev === undefined) delete process.env.GROWTH_INTERNAL_USER_IDS;
      else process.env.GROWTH_INTERNAL_USER_IDS = prev;
    }
  });

  it('支付宝测试单：不在售、发货不加点不记流水、不计入营收', async () => {
    const b = new BillingStore(q);
    assert.strictEqual(findSellableSku('pay_test'), undefined);
    assert.strictEqual(findSku('pay_test'), PAY_TEST_SKU);
    await b.activate('ut');
    const before = (await b.getAccount('ut'))!.points;
    const s0 = await b.stats(30);
    const o = await b.createOrder('ut', PAY_TEST_SKU, PAY_TEST_SKU.listCents);
    assert.strictEqual(Number(o.amount_cents), 1);
    assert.strictEqual(await b.fulfill(o.order_no, 'alipay:T1'), 'ok');
    assert.strictEqual((await b.getAccount('ut'))!.points, before);
    const rows = await q('SELECT COUNT(*) n FROM mcp_points_ledger WHERE ref = ?', [o.order_no]);
    assert.strictEqual(Number(rows[0].n), 0);
    const s1 = await b.stats(30);
    assert.deepStrictEqual(s1.revenue, s0.revenue);
  });

  it('旧版 mcp_api_key 表自动补 user_id 列；用户只能吊销自己的 Key', async () => {
    await q(`CREATE TABLE mcp_api_key (
      id INT AUTO_INCREMENT PRIMARY KEY, key_hash CHAR(64) NOT NULL, key_prefix VARCHAR(16) NOT NULL,
      scope VARCHAR(16) NOT NULL DEFAULT 'all', owner VARCHAR(128) NOT NULL, note VARCHAR(255) NULL,
      status VARCHAR(16) NOT NULL DEFAULT 'active', daily_limit INT NOT NULL DEFAULT 2000,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, last_used_at DATETIME NULL,
      UNIQUE KEY uk_mcp_key_hash (key_hash))`);
    const s = new McpStore(q);
    const { key } = await s.create({ scope: 'all', owner: 'user:u9', userId: 'u9' });
    const row = await s.findActive(key);
    assert.strictEqual(row!.user_id, 'u9');
    assert.strictEqual(await s.countActiveByUser('u9'), 1);
    assert.strictEqual(await s.revokeOwn(Number(row!.id), 'intruder'), false);
    assert.strictEqual(await s.revokeOwn(Number(row!.id), 'u9'), true);
    assert.strictEqual(await s.findActive(key), null);
  });

  it('用量看板只算用户自助 Key：活跃用户、回访、失败、按单价折算点数', async () => {
    const s = new McpStore(q);
    const b = new BillingStore(q);
    await b.activate('ua');
    const { key: ka } = await s.create({ scope: 'all', owner: 'user:ua', userId: 'ua' });
    const { key: kadmin } = await s.create({ scope: 'all', owner: '测试' });
    const ra = (await s.findActive(ka))!;
    const radm = (await s.findActive(kadmin))!;
    for (const [tool, ok] of [['knowledge_get', true], ['knowledge_get', true], ['knowledge_get', false]] as const)
      await s.log({ keyId: Number(ra.id), product: 'agent', tool, ok, latencyMs: 5 });
    await s.log({ keyId: Number(radm.id), product: 'agent', tool: 'knowledge_get', ok: true, latencyMs: 5 });
    // 昨天也来过一次＝回访
    await q("INSERT INTO mcp_call_log (key_id, product, tool, ok, latency_ms, created_at) VALUES (?, 'agent', 'knowledge_search', 1, 5, DATE_SUB(NOW(), INTERVAL 1 DAY))", [ra.id]);
    const u = await b.usageStats(30);
    const kg = u.tools.find((t: any) => t.tool === 'knowledge_get');
    assert.deepStrictEqual([kg.calls, kg.failed, kg.users, kg.wouldBePoints], [3, 1, 1, 4]);
    assert.ok(u.activeUsers >= 1 && u.repeatUsers >= 1);
    assert.ok(u.topUsers.some((x: any) => x.userId === 'ua' && x.activeDays === 2));
    assert.ok(!u.topUsers.some((x: any) => !x.userId));
    assert.ok(u.signups.length >= 1);
  });
});

describe('MCP 计价表', () => {
  it('三阶段价格：免费 0、半价五折、正式价＝原价；阶段按北京时间切换', () => {
    for (const s of SKUS) {
      assert.strictEqual(phasePrice(s, 'free'), 0);
      assert.strictEqual(phasePrice(s, 'half'), Math.round(s.listCents / 2));
      assert.strictEqual(phasePrice(s, 'full'), s.listCents);
    }
    // 2026-11-01 起取消免费（送体验点、用完充值），半价从 12-01 提前到 11-01
    assert.strictEqual(currentPhase(new Date('2026-10-31T23:59:59+08:00')).id, 'free');
    assert.strictEqual(currentPhase(new Date('2026-11-01T00:00:00+08:00')).id, 'half');
    assert.strictEqual(currentPhase(new Date('2026-12-01T00:00:00+08:00')).id, 'half');
    assert.strictEqual(TRIAL_POINTS, 100);
    assert.strictEqual(MEMBER_MONTHLY_POINTS, 800);
    assert.strictEqual(currentPhase(new Date('2027-06-01T00:00:00+08:00')).next, null);
    assert.strictEqual(TRIAL_DAYS, 14);
    // Invest 单价（2026-11-04 owner 方案 A）
    assert.strictEqual(toolCost('market_snapshot'), 5);
    assert.strictEqual(toolCost('fear_series'), 10);
    assert.strictEqual(toolCost('bias_series'), 10);
    assert.strictEqual(toolCost('macro_series'), 5);
    assert.strictEqual(toolCost('methodology_get'), 0);
    assert.strictEqual(toolCost('unknown_tool'), 1);
  });
});

describe('内部账号过滤片段', () => {
  it('名单为空不加条件；非空按列生成 NOT IN 占位', () => {
    assert.deepStrictEqual(notInternal('m.user_id', []), { sql: '', params: [] });
    assert.deepStrictEqual(notInternal('m.user_id', ['a', 'b']), {
      sql: ' AND m.user_id NOT IN (?,?)',
      params: ['a', 'b'],
    });
  });
});
