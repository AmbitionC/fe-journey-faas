import * as assert from 'assert';
import {
  bjDay,
  buildHeatmap,
  joinedMonth,
  mergeDayCounts,
  sanitizeProfileSlug,
  streakStats,
} from '../src/common/publicProfile';
import { PublicProfileService } from '../src/service/publicProfile';

describe('公开个人主页：纯函数', () => {
  it('热力图按北京时间补齐到今天，老的在前', () => {
    const now = new Date('2026-11-30T18:00:00Z'); // 北京 12-01 02:00
    const hm = buildHeatmap({ '2026-12-01': 2, '2026-11-29': 1 }, 5, now);
    assert.deepStrictEqual(
      hm.map(d => d.date),
      ['2026-11-27', '2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01']
    );
    assert.deepStrictEqual(
      hm.map(d => d.count),
      [0, 0, 1, 0, 2]
    );
  });

  it('连续天数：今天没学不算断，中间空一天就断', () => {
    const mk = (cs: number[]) =>
      cs.map((count, i) => ({ date: String(i), count }));
    assert.deepStrictEqual(streakStats(mk([1, 1, 1, 0, 1, 1, 0])), {
      activeDays: 5,
      longestStreak: 3,
      currentStreak: 2,
    });
    assert.deepStrictEqual(streakStats(mk([1, 0, 0])), {
      activeDays: 1,
      longestStreak: 1,
      currentStreak: 0,
    });
    assert.strictEqual(streakStats(mk([1, 1, 1])).currentStreak, 3);
  });

  it('多来源相加；slug 只认邀请码格式；加入时间只到月', () => {
    assert.deepStrictEqual(mergeDayCounts({ a: 1 }, { a: 2, b: 1 }), {
      a: 3,
      b: 1,
    });
    assert.strictEqual(sanitizeProfileSlug('a1b2c3d4'), 'a1b2c3d4');
    assert.strictEqual(sanitizeProfileSlug("1' or 1=1"), '');
    assert.strictEqual(sanitizeProfileSlug(''), '');
    assert.strictEqual(
      joinedMonth(new Date('2026-07-31T20:00:00Z')),
      '2026-08'
    );
    assert.strictEqual(bjDay('2026-11-30T16:00:00Z'), '2026-12-01');
  });
});

/** 只模拟用到的仓库方法：够验证隐私分支即可 */
function svcWith(user: any) {
  const svc = new PublicProfileService();
  svc.internalUserIds = ['13800000000'];
  const emptyQb: any = new Proxy(
    {},
    { get: (_t, k) => (k === 'getRawMany' ? async () => [] : () => emptyQb) }
  );
  const repo: any = {
    find: async () => [],
    findOne: async () => user,
    count: async () => 0,
    save: async (u: any) => u,
    createQueryBuilder: () => emptyQb,
  };
  Object.assign(svc, {
    userModel: repo,
    viewLogModel: repo,
    articleModel: repo,
    readingStateModel: repo,
    quizModel: repo,
    missionSubmissionModel: repo,
    submissionModel: repo,
    problemModel: repo,
    cohortService: { myBadges: async () => [] },
    badgeService: {
      membership: async (uid: string) =>
        uid === '13912345678'
          ? { since: new Date(Date.now() - 9.5 * 86400000), active: true }
          : { since: null, active: false },
      firstVisit: async () => new Date('2026-08-01T02:00:00Z'),
      publicEarned: async () => ({ worn: [], earned: [], total: 41 }),
      primaryBadges: async () => new Map(),
    },
  });
  return svc;
}

describe('公开个人主页：隐私', () => {
  const base = {
    id: 7,
    phoneNumber: '13912345678',
    nickName: '小王13912345678',
    avatar: '',
    inviteCode: 'ab12cd34',
    createTime: new Date('2026-08-03T00:00:00Z'),
  };

  it('公开时：昵称里的手机号打码，绝不回手机号', async () => {
    const data: any = await svcWith({ ...base }).getProfile('ab12cd34', null);
    assert.strictEqual(data.visible, true);
    assert.strictEqual(data.isMe, false);
    assert.strictEqual(data.owner.nickName, '小王139******78');
    assert.strictEqual(data.owner.joinedAt, '2026-08');
    assert.ok(!JSON.stringify(data).includes('13912345678'));
    assert.strictEqual(data.heatmap.length, 365);
    // 付费会员：天数从第一次付费算起；首次来访给到日
    assert.deepStrictEqual(data.owner.member.days, 10);
    assert.strictEqual(data.owner.firstVisitAt, '2026-08-01');
    assert.ok(data.achievements);
  });

  it('关闭公开时别人看不到会员和首次来访', async () => {
    const other: any = await svcWith({
      ...base,
      profilePublic: false,
    }).getProfile('ab12cd34', null);
    assert.strictEqual(other.owner.member, undefined);
    assert.strictEqual(other.owner.firstVisitAt, undefined);
  });

  it('用户关掉公开：别人只拿到「未公开」，本人照常看到全量', async () => {
    const hidden = { ...base, profilePublic: false };
    const other: any = await svcWith(hidden).getProfile(
      'ab12cd34',
      '13700000000'
    );
    assert.strictEqual(other.visible, false);
    assert.strictEqual(other.stats, undefined);
    assert.strictEqual(other.heatmap, undefined);
    const me: any = await svcWith(hidden).getProfile('ab12cd34', '13912345678');
    assert.strictEqual(me.isMe, true);
    assert.ok(me.stats);
  });

  it('测试 / 内部账号对外当不存在，也不进排行榜链接', async () => {
    for (const u of [
      { ...base, role: 'test' },
      { ...base, nickName: '巡检测试' },
      { ...base, phoneNumber: '13800000000' },
    ]) {
      assert.strictEqual(await svcWith(u).getProfile('ab12cd34', null), null);
      const slugs = await svcWith(u).profileSlugs([u as any]);
      assert.strictEqual(slugs.size, 0);
    }
    const ok = await svcWith(base).profileSlugs([base as any]);
    assert.strictEqual(ok.get('13912345678'), 'ab12cd34');
    const hidden = { ...base, profilePublic: false };
    assert.strictEqual(
      (await svcWith(hidden).profileSlugs([hidden as any])).size,
      0
    );
  });

  it('不存在的 / 非法 slug 返回 null（前端显示没找到）', async () => {
    assert.strictEqual(await svcWith(null).getProfile('zzzz9999', null), null);
    assert.strictEqual(await svcWith(base).getProfile('../x', null), null);
  });

  it('测试号本人登录时仍能看到自己的主页', async () => {
    const u = { ...base, role: 'test' };
    const me: any = await svcWith(u).getProfile('ab12cd34', '13912345678');
    assert.strictEqual(me.isMe, true);
  });
});
