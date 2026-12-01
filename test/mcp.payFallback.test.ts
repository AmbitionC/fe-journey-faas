import * as assert from 'assert';
import { ALIPAY_PAUSED_NOTICE, handleSelfServe, pricing } from '../src/mcp/selfServe';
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
  const r: any = {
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
        return 'ok';
      },
    },
  };
  return { r, fulfilled };
}

async function post(r: any, path: string, body: any) {
  const res: any = { statusCode: 0, body: '', setHeader() {}, end(b?: any) { this.body = String(b || ''); } };
  await handleSelfServe({ headers: {} } as any, res, new URL(`http://x${path}`), r, Buffer.from(JSON.stringify(body)), 'POST');
  return { status: res.statusCode, json: JSON.parse(res.body) };
}

describe('支付宝暂停、微信扫码临时收款（2026-12-01）', () => {
  before(() => PAY_ENV.forEach(k => delete process.env[k]));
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

  it('点「我已支付」立即发放，handled_by 记 wechat:self_report', async () => {
    const { r, fulfilled } = rt();
    await post(r, '/mcp/me/orders', { sku: 'member_month' });
    const x = await post(r, '/mcp/me/orders/paid', { orderNo: 'MJ20261201ABCDEF12' });
    assert.strictEqual(x.status, 200);
    assert.deepStrictEqual(fulfilled, [['MJ20261201ABCDEF12', 'wechat:self_report']]);
    assert.strictEqual(x.json.data.status, 'paid');
  });
});
