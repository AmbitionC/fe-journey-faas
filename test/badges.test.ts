import * as assert from 'assert';
import {
  BADGES,
  BADGE_MAP,
  BADGE_SERIES,
  EMPTY_METRICS,
  bjHour,
  longestRun,
  meets,
  newlyEarned,
  progressOf,
  publicBadge,
} from '../src/common/badges';
import { BadgeService } from '../src/service/badge';

describe('徽章定义', () => {
  it('编号唯一、系列都存在、门槛为正', () => {
    assert.strictEqual(new Set(BADGES.map(b => b.id)).size, BADGES.length);
    const series = new Set(BADGE_SERIES.map(s => s.id));
    for (const b of BADGES) {
      assert.ok(series.has(b.series), b.id);
      assert.ok(b.threshold > 0, b.id);
      assert.ok(/^[a-z0-9-]{3,48}$/.test(b.id), b.id);
    }
    assert.ok(BADGES.length >= 40);
  });

  it('同系列分级门槛递增', () => {
    for (const s of ['reader', 'streak', 'solver', 'interview', 'mastery']) {
      const tiers = BADGES.filter(
        b => b.series === s && b.tier !== 'single'
      ).map(b => b.threshold);
      assert.deepStrictEqual(
        tiers,
        [...tiers].sort((a, b) => a - b),
        s
      );
    }
  });

  it('达标判定与进度；名次越小越好、0 是未上榜', () => {
    const m = { ...EMPTY_METRICS, articlesRead: 12, bestRank: 0 };
    assert.strictEqual(meets(BADGE_MAP.get('reader-1')!, m), true);
    assert.strictEqual(meets(BADGE_MAP.get('reader-2')!, m), false);
    assert.deepStrictEqual(progressOf(BADGE_MAP.get('reader-2')!, m), {
      current: 12,
      target: 50,
    });
    assert.strictEqual(meets(BADGE_MAP.get('rank-top10')!, m), false);
    assert.strictEqual(
      meets(BADGE_MAP.get('rank-top10')!, { ...m, bestRank: 3 }),
      true
    );
    assert.strictEqual(
      meets(BADGE_MAP.get('rank-first')!, { ...m, bestRank: 3 }),
      false
    );
    const ids = newlyEarned(
      { ...m, signedUp: 1 },
      new Set(['origin-signup'])
    ).map(b => b.id);
    assert.deepStrictEqual(ids.sort(), ['origin-first-read', 'reader-1']);
  });

  it('隐藏徽章未获得前不透露名字和条件', () => {
    const owl = BADGE_MAP.get('hidden-night-owl')!;
    assert.strictEqual(publicBadge(owl, false).name, '???');
    assert.ok(!publicBadge(owl, false).desc.includes('23'));
    assert.strictEqual(publicBadge(owl, true).name, '夜猫子');
  });

  it('最长连续天数与北京时间小时', () => {
    assert.strictEqual(
      longestRun([
        '2026-11-01',
        '2026-11-02',
        '2026-11-03',
        '2026-11-05',
        '2026-11-03',
      ]),
      3
    );
    assert.strictEqual(longestRun([]), 0);
    assert.strictEqual(longestRun(['2026-02-28', '2026-03-01']), 2);
    assert.strictEqual(bjHour('2026-11-30T15:30:00Z'), 23);
  });
});

/** 按 SQL 片段返回假数据：验证指标计算与发放流程，不连库 */
function fakeService(tables: Record<string, any[]>, existing: string[] = []) {
  const svc = new BadgeService();
  svc.internalUserIds = [];
  const owned = new Map<string, any>(
    existing.map(id => [
      id,
      {
        badge_id: id,
        awarded_at: new Date(),
        seen_at: new Date(),
        worn_order: null,
      },
    ])
  );
  const writes: string[] = [];
  const q = async (sql: string, params: any[] = []) => {
    if (sql.startsWith('CREATE TABLE')) return [];
    if (sql.startsWith('INSERT IGNORE INTO user_badge')) {
      owned.set(params[1], {
        badge_id: params[1],
        awarded_at: new Date(),
        seen_at: null,
        worn_order: null,
      });
      writes.push(params[1]);
      return [];
    }
    if (sql.startsWith('UPDATE user_badge SET seen_at')) {
      for (const id of params.slice(2))
        if (owned.get(id)) owned.get(id).seen_at = new Date();
      return [];
    }
    if (sql.startsWith('UPDATE user_badge SET worn_order = NULL')) {
      for (const r of owned.values()) r.worn_order = null;
      return [];
    }
    if (sql.startsWith('UPDATE user_badge SET worn_order')) {
      owned.get(params[2]).worn_order = params[0];
      return [];
    }
    if (sql.includes('FROM user_badge')) return [...owned.values()];
    for (const [k, v] of Object.entries(tables)) if (sql.includes(k)) return v;
    return [];
  };
  Object.assign(svc, {
    userModel: {
      manager: { query: q },
      findOne: async () => ({
        phoneNumber: '13900000000',
        nickName: '小王',
        createTime: new Date('2025-10-01T00:00:00Z'),
      }),
      createQueryBuilder: () => ({
        where: () => ({ getMany: async () => [] }),
      }),
    },
    entitlementService: { hasActiveSkillMembership: async () => false },
    redisService: {
      set: async () => 'OK',
      get: async (k: string) =>
        k === 'practice:state:knowledge:13900000000'
          ? JSON.stringify({
              practice: {
                a1: {
                  q1: {
                    choice: 'A',
                    correct: true,
                    at: Date.parse('2026-11-06T02:00:00Z'),
                  },
                  q2: { choice: 'B', correct: true, at: 1 },
                  q3: { choice: 'C', correct: true, at: 1 },
                },
                a2: {
                  q1: {
                    choice: 'A',
                    correct: false,
                    at: Date.parse('2026-11-06T03:00:00Z'),
                  },
                },
              },
            })
          : null,
    },
  });
  return { svc, writes };
}

describe('徽章发放', () => {
  const tables = {
    'GROUP BY module': [
      { module: 'knowledge', cnt: 40 },
      { module: 'interview', cnt: 12 },
    ],
    'DISTINCT viewDate': [
      { d: '2026-11-01' },
      { d: '2026-11-02' },
      { d: '2026-11-03' },
    ],
    'SELECT createTime t FROM article_view_log': [
      { t: new Date('2026-11-01T16:30:00Z') }, // 北京 11-02 00:30：算 11-01 的深夜
      { t: new Date('2026-11-02T22:00:00Z') }, // 北京 06:00 早起
    ],
    'FROM algorithm_submission s': [
      { pid: 1, t: new Date('2026-11-04T02:00:00Z'), diff: 'easy' },
      { pid: 2, t: new Date('2026-11-04T03:00:00Z'), diff: 'hard' },
    ],
    'FROM quiz_attempt': [{ c: 3, n: 3, t: new Date('2026-11-05T02:00:00Z') }],
    'FROM `order`': [{ t: null }],
  };

  it('指标从各表算出：篇数、连续天数（跨阅读 / 刷题 / 练一练）、困难题、满分、注册时长', async () => {
    const { svc } = fakeService(tables);
    const m = await svc.metrics(
      {
        phoneNumber: '13900000000',
        createTime: new Date('2025-10-01T00:00:00Z'),
      } as any,
      new Date('2026-11-30T00:00:00Z')
    );
    assert.strictEqual(m.articlesRead, 52);
    assert.strictEqual(m.interviewRead, 12);
    assert.strictEqual(m.modulesRead, 2);
    assert.strictEqual(m.longestStreak, 6); // 11-01 ~ 11-06（11-06 是文章练一练）
    assert.strictEqual(m.quizzes, 3); // quiz_attempt 1 + 练一练 2 篇
    assert.strictEqual(m.algoSolved, 2);
    assert.strictEqual(m.hardSolved, 1);
    assert.strictEqual(m.quizPerfect, 2);
    assert.strictEqual(m.earlyDays, 1);
    assert.strictEqual(m.nightDays, 1);
    assert.strictEqual(m.memberPaid, 0);
    assert.ok(m.accountDays >= 365);
  });

  it('换新插画时，之前领过、看过的徽章重放一次颁奖，再看过就不再重放', async () => {
    const { svc } = fakeService(tables, ['origin-signup']);
    svc.artReplayAt = null;
    await svc.check('13900000000');
    const all = (await svc.owned('13900000000')).map(r => r.badgeId);
    await svc.markSeen('13900000000', all);
    assert.strictEqual((await svc.check('13900000000')).unseen.length, 0);
    svc.artReplayAt = new Date(Date.now() + 60_000);
    const r = await svc.check('13900000000');
    assert.strictEqual(r.unseen.length, all.length);
    // 模拟换画之后再看：seen_at 晚于重放时刻
    svc.artReplayAt = new Date(Date.now() - 60_000);
    assert.strictEqual((await svc.check('13900000000')).unseen.length, 0);
  });

  it('判定只发新达标的，未读的返回给前端；看过后不再返回；佩戴只能戴已获得的', async () => {
    const { svc, writes } = fakeService(tables, ['origin-signup']);
    svc.artReplayAt = null; // 重放另有用例，这里只看正常发放
    const r1 = await svc.check('13900000000');
    assert.ok(!writes.includes('origin-signup'));
    for (const id of [
      'reader-2',
      'streak-1',
      'solver-hard',
      'quiz-perfect',
      'hidden-anniversary',
      'origin-first-ac',
    ])
      assert.ok(writes.includes(id), id);
    assert.ok(!writes.includes('reader-3'));
    assert.ok(!writes.includes('member-join'));
    assert.strictEqual(r1.unseen.length, writes.length);
    await svc.markSeen('13900000000', writes);
    const r2 = await svc.check('13900000000');
    assert.strictEqual(r2.unseen.length, 0);
    await svc.wear('13900000000', ['reader-2', 'solver-hard']);
    await assert.rejects(() => svc.wear('13900000000', ['reader-4']));
    await assert.rejects(() =>
      svc.wear('13900000000', [
        'reader-1',
        'reader-2',
        'streak-1',
        'solver-hard',
      ])
    );
    const pub = await svc.publicEarned('13900000000');
    assert.deepStrictEqual(
      pub.worn.map((b: any) => b.id),
      ['reader-2', 'solver-hard']
    );
  });

  it('徽章墙：隐藏且没拿到的不给进度', async () => {
    const { svc } = fakeService({});
    const mine: any = await svc.mine('13900000000');
    const owl = mine.badges.find((b: any) => b.id === 'hidden-night-owl');
    assert.strictEqual(owl.name, '???');
    assert.strictEqual(owl.progress, null);
    const r = mine.badges.find((b: any) => b.id === 'reader-1');
    assert.deepStrictEqual(r.progress, { current: 0, target: 10 });
  });
});
