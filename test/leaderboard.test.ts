import * as assert from 'assert';
import {
  beijingMonthStart,
  isRankingExcluded,
  isTestNickName,
  publicNickName,
} from '../src/common/leaderboard';

describe('排行榜工具', () => {
  it('昵称里的手机号 / 长串数字打码，普通昵称原样', () => {
    assert.strictEqual(publicNickName('13812345678'), '138******78');
    assert.strictEqual(publicNickName('小王13812345678'), '小王138******78');
    assert.strictEqual(publicNickName('前端小王2026'), '前端小王2026');
    assert.strictEqual(publicNickName(''), '匿名用户');
    assert.strictEqual(publicNickName(null), '匿名用户');
  });

  it('本月起点按北京时间算', () => {
    // 北京时间 12-01 07:00 = UTC 11-30 23:00，本月应是 12 月
    const d = beijingMonthStart(new Date('2026-11-30T23:00:00Z'));
    assert.strictEqual(d.toISOString(), '2026-11-30T16:00:00.000Z');
    const e = beijingMonthStart(new Date('2026-11-12T10:00:00Z'));
    assert.strictEqual(e.toISOString(), '2026-10-31T16:00:00.000Z');
  });
});

describe('测试账号不上榜', () => {
  it('巡检 / 测试类昵称排除，真实昵称保留', () => {
    for (const n of ['巡检测试', '巡检机器人', '拨测01', '回归测试', '测试账号2', '自测号', 'test', 'QA-1', 'bot'])
      assert.strictEqual(isTestNickName(n), true, n);
    for (const n of ['用户_202617', '小陈的小木屋', '测试工程师小王', 'hmy', '数学天才琪露诺', 'testing大佬', '', null])
      assert.strictEqual(isTestNickName(n), false, String(n));
  });

  it('role=test 或内部名单里的手机号排除', () => {
    assert.strictEqual(isRankingExcluded({ nickName: '小王', role: 'test' }), true);
    assert.strictEqual(isRankingExcluded({ phoneNumber: '13800000000', nickName: '小王' }, ['13800000000']), true);
    assert.strictEqual(isRankingExcluded({ phoneNumber: '13900000000', nickName: '小王', role: 'user' }, ['13800000000']), false);
    assert.strictEqual(isRankingExcluded(undefined), false);
  });
});
