import * as assert from 'assert';
import { ALIPAY_PAUSED_NOTICE, handleBillingAdmin, handleSelfServe, pricing, REVOKE_NOTICE_TITLE, reviewUrlOf } from '../src/mcp/selfServe';
import { fakeAlipayCfg } from './fakeAlipay';

/**
 * 2026-12-01 owner：支付宝收款额度被调为 0，临时方案——支付宝置灰并说明原因，
 * 微信收款码重开，用户点「我已支付」即发放（不做到账校验，handled_by 记 wechat:self_report）。
 */

const NOW = new Date('2026-12-01T12:00:00+08:00');
const PAY_ENV = ['ALIPAY_PAUSED', 'WECHAT_QR_ENABLED', 'WECHAT_TRUST_REPORT'];

function rt() {
  const fulfilled: [string, string][] = [];
  const orders: Record<string, any> = {};
  const clock = { waited: 0 };
  const qrShown: string[] = [];
  const notices: any[] = [];
  const mails: any[] = [];
  const revoked: string[] = [];
  const r: any = {
    payNotify: { notify: async (ev: any) => { mails.push(ev); return {}; } },
    alipay: { ...fakeAlipayCfg, maxCents: 5000 },
    now: () => NOW,
    userIdOf: async () => 'u1',
    billing: {
      activate: async () => ({ created: false }),
      createOrder: async (_u: string, sku: any, amount: number) => {
        const o = { order_no: 'MJ20261201ABCDEF12', user_id: 'u1', sku: sku.sku, amount_cents: amount, status: 'pending', reused: false };
        orders[o.order_no] = o;
        return o;
      },
      reportPaid: async (no: string) => {
        orders[no].status = 'self_reported';
        return true;
      },
      getOrder: async (no: string) => orders[no] || null,
      fulfill: async (no: string, actor: string) => {
        fulfilled.push([no, actor]);
        orders[no].status = 'paid';
        orders[no].handled_by = actor;
        return 'ok';
      },
      markQrShown: async (no: string) => {
        qrShown.push(no);
      },
      secondsSinceQr: async () => clock.waited,
      revokeSelfReported: async (no: string) => {
        const o = orders[no];
        if (!o) return 'not_found';
        if (o.status !== 'paid' || o.handled_by !== 'wechat:self_report') return 'not_revocable';
        o.status = 'revoked';
        revoked.push(no);
        return 'ok';
      },
      addNotice: async (userId: string, title: string, body: string, ref?: string) => {
        notices.push({ id: notices.length + 1, user_id: userId, title, body, ref, read: false });
      },
      unreadNotices: async (u: string) => notices.filter(n => n.user_id === u && !n.read),
      readNotice: async (_u: string, id: number) => {
        const n = notices.find(x => x.id === id);
        if (n) n.read = true;
      },
      markAppeal: async (no: string) => orders[no]?.status === 'revoked',
    },
  };
  return { r, fulfilled, clock, qrShown, notices, mails, revoked };
}

async function post(r: any, path: string, body: any) {
  const res: any = { statusCode: 0, body: '', setHeader() {}, end(b?: any) { this.body = String(b || ''); } };
  await handleSelfServe({ headers: {} } as any, res, new URL(`http://x${path}`), r, Buffer.from(JSON.stringify(body)), 'POST');
  return { status: res.statusCode, json: JSON.parse(res.body) };
}

describe('支付宝暂停、微信扫码临时收款（2026-12-01）', () => {
  before(() => PAY_ENV.forEach(k => (process.env[k] = '1')));
  after(() => PAY_ENV.forEach(k => (process.env[k] = '0')));

  it('价目只给微信，带支付宝暂停说明；年卡不再缺货', () => {
    const p = pricing(NOW, true, 5000, 'invest');
    assert.deepStrictEqual(p.payChannels, ['wechat_qr']);
    assert.strictEqual(p.alipayPaused, ALIPAY_PAUSED_NOTICE);
    assert.ok(p.skus.every(s => !s.soldOut && s.purchasable));
  });

  it('下单不给支付宝链接、给微信收款码；取支付宝链接接口回暂停说明', async () => {
    const { r } = rt();
    const m = await post(r, '/mcp/me/orders', { sku: 'member_month' });
    assert.strictEqual(m.status, 200);
    assert.strictEqual(m.json.data.alipayUrl, null);
    assert.ok(m.json.data.qr);
    assert.strictEqual(m.json.data.alipayPaused, ALIPAY_PAUSED_NOTICE);
    const a = await post(r, '/mcp/me/orders/alipay', { orderNo: 'MJ20261201ABCDEF12' });
    assert.deepStrictEqual([a.status, a.json.code], [400, 'alipay_paused']);
  });

  it('展示收款码满 40 秒后点「我已完成支付」立即发放，handled_by 记 wechat:self_report', async () => {
    const { r, fulfilled, clock, qrShown } = rt();
    await post(r, '/mcp/me/orders', { sku: 'member_month' });
    assert.deepStrictEqual(qrShown, ['MJ20261201ABCDEF12']);
    clock.waited = 40;
    const x = await post(r, '/mcp/me/orders/paid', { orderNo: 'MJ20261201ABCDEF12' });
    assert.strictEqual(x.status, 200);
    assert.deepStrictEqual(fulfilled, [['MJ20261201ABCDEF12', 'wechat:self_report']]);
    assert.strictEqual(x.json.data.status, 'paid');
  });

  it('不满 40 秒就点：先进入确认中，计时在后台，轮询到点才发放', async () => {
    const { r, fulfilled, clock } = rt();
    await post(r, '/mcp/me/orders', { sku: 'member_month' });
    clock.waited = 5;
    const x = await post(r, '/mcp/me/orders/paid', { orderNo: 'MJ20261201ABCDEF12' });
    assert.strictEqual(x.json.data.status, 'self_reported');
    assert.deepStrictEqual(fulfilled, []);
    // 下单接口与订单视图都不透出剩余秒数
    assert.ok(!JSON.stringify(x.json).match(/remain|seconds|wait/i));
    clock.waited = 39;
    const y = await post(r, '/mcp/me/orders/wechat/sync', { orderNo: 'MJ20261201ABCDEF12' });
    assert.strictEqual(y.json.data.status, 'self_reported');
    clock.waited = 41;
    const z = await post(r, '/mcp/me/orders/wechat/sync', { orderNo: 'MJ20261201ABCDEF12' });
    assert.strictEqual(z.json.data.status, 'paid');
    assert.deepStrictEqual(fulfilled, [['MJ20261201ABCDEF12', 'wechat:self_report']]);
  });

  it('收款邮件写明已先发放，并带一键核对链接', async () => {
    const { r, mails, clock } = rt();
    await post(r, '/mcp/me/orders', { sku: 'member_month' });
    clock.waited = 60;
    await post(r, '/mcp/me/orders/paid', { orderNo: 'MJ20261201ABCDEF12' });
    assert.strictEqual(mails.length, 1);
    assert.strictEqual(mails[0].autoGranted, true);
    assert.strictEqual(mails[0].reviewUrl, reviewUrlOf('MJ20261201ABCDEF12'));
    assert.ok(mails[0].reviewUrl.endsWith('/developer?order=MJ20261201ABCDEF12'));
  });

  it('后台判没到账：收回并给用户发站内信，用户可申诉；已收回的单不能重复收回', async () => {
    const { r, clock, notices, revoked, mails } = rt();
    await post(r, '/mcp/me/orders', { sku: 'member_month' });
    clock.waited = 60;
    await post(r, '/mcp/me/orders/paid', { orderNo: 'MJ20261201ABCDEF12' });
    const admin = (path: string, body: any) =>
      handleBillingAdmin(path, 'POST', new URL(`http://x${path}`), body, r, { headers: {} } as any);
    const a = await admin('/mcp/admin/orders/revoke', { orderNo: 'MJ20261201ABCDEF12' });
    assert.strictEqual(a!.status, 200);
    assert.deepStrictEqual(revoked, ['MJ20261201ABCDEF12']);
    assert.strictEqual(notices.length, 1);
    assert.strictEqual(notices[0].title, REVOKE_NOTICE_TITLE);
    assert.ok(notices[0].body.includes('MJ20261201ABCDEF12'));
    const again = await admin('/mcp/admin/orders/revoke', { orderNo: 'MJ20261201ABCDEF12' });
    assert.strictEqual(again!.status, 400);

    const res: any = { statusCode: 0, body: '', setHeader() {}, end(b?: any) { this.body = String(b || ''); } };
    await handleSelfServe({ headers: {} } as any, res, new URL('http://x/mcp/me/notices'), r, Buffer.from(''), 'GET');
    const list = JSON.parse(res.body).data;
    assert.strictEqual(list.length, 1);
    assert.strictEqual(list[0].appealable, true);
    const ap = await post(r, '/mcp/me/notices/appeal', { id: list[0].id, orderNo: 'MJ20261201ABCDEF12' });
    assert.strictEqual(ap.status, 200);
    assert.strictEqual(notices[0].read, true);
    assert.strictEqual(mails[mails.length - 1].appeal, true);
  });
});
