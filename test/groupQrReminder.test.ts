import * as assert from 'assert';
import {
  decideReminder,
  buildReminderMail,
  sendReminder,
  fmtBeijing,
  GROUP_QR_ADMIN_URL,
} from '../src/service/ops/groupQrReminder';

// 2026-12-19 周六 10:00 北京时间
const SAT = new Date('2026-12-19T02:00:00Z');

describe('群二维码每周提醒', () => {
  it('近 2 天内换过就不发', () => {
    const d = decideReminder('Thu, 17 Dec 2026 12:00:00 GMT', SAT);
    assert.strictEqual(d.send, false);
    assert.strictEqual(d.reason, 'fresh');
  });

  it('超过 2 天没换就发，正文写清上次更新和到期时间', () => {
    const d = decideReminder('Fri, 11 Dec 2026 03:00:00 GMT', SAT);
    assert.ok(d.send);
    if (!d.send) return;
    assert.strictEqual(d.reason, 'stale');
    const m = buildReminderMail(d);
    assert.strictEqual(m.subject, '该换微信群二维码了');
    assert.ok(m.html.includes('12月11日 周五 11:00'));
    assert.ok(m.html.includes('已经过期'));
    assert.ok(m.html.includes(GROUP_QR_ADMIN_URL));
  });

  it('查不到文件也提醒；force 无视新鲜度', () => {
    const miss = decideReminder(null, SAT);
    assert.ok(miss.send && miss.reason === 'missing');
    assert.ok(buildReminderMail(miss as any).html.includes('没查到'));
    const forced = decideReminder('Sat, 19 Dec 2026 01:00:00 GMT', SAT, true);
    assert.ok(forced.send && forced.reason === 'forced');
    assert.ok(buildReminderMail(forced as any, true).subject.startsWith('[测试]'));
  });

  it('北京时间格式化', () => {
    assert.strictEqual(fmtBeijing('2026-12-13T16:05:00Z'), '12月14日 周一 00:05');
  });

  it('收件人取 PAY_NOTIFY_EMAIL，没配就不发', async () => {
    let to = '';
    const fake = async (p: any) => {
      to = p.to;
      return { sent: true };
    };
    const r = await sendReminder({ PAY_NOTIFY_EMAIL: 'owner@example.com' }, { subject: 's', html: 'h' }, fake);
    assert.ok(r.sent);
    assert.strictEqual(to, 'owner@example.com');
    assert.strictEqual(r.to, 'ow***@example.com');
    const none = await sendReminder({}, { subject: 's', html: 'h' }, fake);
    assert.deepStrictEqual(none, { sent: false, reason: 'no_recipient' });
  });
});
