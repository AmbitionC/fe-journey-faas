/**
 * 徽章（成就）定义与判定（2026-11-30 owner：正向反馈 + 徽章集齐 + 可佩戴炫耀）。
 *
 * 约定：
 * - 每枚徽章由「指标 ≥ 门槛」判定，指标全部来自库里已有的真实行为数据（BadgeService.metrics），
 *   不靠用户自报、不靠前端本地数据。新增一枚徽章 = 在 BADGES 里加一行。
 * - 分级系列（读文章、连续学习……）一个图形按铜 / 银 / 金 / 钻四档；素材在前端 src/assets/art/。
 * - hidden=true 的彩蛋徽章，没拿到之前对用户只显示「???」，不透露门槛。
 * - 已经发出去的徽章永不回收（门槛以后调高也不收回）。
 */

export type BadgeTier = 'bronze' | 'silver' | 'gold' | 'diamond' | 'single';
export type BadgeRarity = 'common' | 'rare' | 'epic' | 'legendary';

export type BadgeMetric =
  | 'signedUp'
  | 'articlesRead'
  | 'interviewRead'
  | 'modulesRead'
  | 'longestStreak'
  | 'algoSolved'
  | 'qbankCorrect'
  | 'hardSolved'
  | 'quizzes'
  | 'quizPerfect'
  | 'mastered'
  | 'projectsPassed'
  | 'cohortDone'
  | 'irisChats'
  | 'irisMessages'
  | 'memberPaid'
  | 'memberDays'
  | 'invites'
  | 'bestRank'
  | 'nightDays'
  | 'earlyDays'
  | 'accountDays';

export interface BadgeSeries {
  id: string;
  name: string;
  /** 一句话：这个系列奖励什么 */
  desc: string;
}

export interface BadgeDef {
  id: string;
  series: string;
  tier: BadgeTier;
  name: string;
  /** 获得条件（给人看的） */
  desc: string;
  metric: BadgeMetric;
  /** 指标 ≥ threshold 即获得；bestRank 是「名次 ≤ threshold」 */
  threshold: number;
  rarity: BadgeRarity;
  hidden?: boolean;
  /** 只有付费会员能拿（会员系列） */
  memberOnly?: boolean;
}

export const BADGE_SERIES: BadgeSeries[] = [
  { id: 'origin', name: '第一次', desc: '迈出第一步' },
  { id: 'reader', name: '读文章', desc: '读过的文章越来越多' },
  { id: 'streak', name: '连续学习', desc: '连续学习不断档' },
  { id: 'solver', name: '刷算法题', desc: '算法题一道道通过' },
  { id: 'qbank', name: '刷笔试题', desc: '央国企、考公笔试题一道道做对' },
  { id: 'interview', name: '读面经', desc: '把面经读透' },
  { id: 'quiz', name: '练一练', desc: '练一练检验自己' },
  { id: 'mastery', name: '掌握知识点', desc: '真正掌握的知识点' },
  { id: 'project', name: '项目实战', desc: '把项目做出来' },
  { id: 'iris', name: '和 Iris 一起学', desc: '和 AI 教练一起学' },
  { id: 'member', name: '会员', desc: '会员身份与陪伴时长' },
  { id: 'invite', name: '邀请朋友', desc: '带朋友一起来学' },
  { id: 'rank', name: '排行榜', desc: '排行榜' },
  { id: 'hidden', name: '彩蛋', desc: '藏起来的惊喜' },
];

const T = (
  id: string,
  series: string,
  tier: BadgeTier,
  name: string,
  desc: string,
  metric: BadgeMetric,
  threshold: number,
  rarity: BadgeRarity,
  extra: Partial<BadgeDef> = {}
): BadgeDef => ({
  id,
  series,
  tier,
  name,
  desc,
  metric,
  threshold,
  rarity,
  ...extra,
});

export const BADGES: BadgeDef[] = [
  T(
    'origin-signup',
    'origin',
    'single',
    '初来乍到',
    '注册 Agent Journey',
    'signedUp',
    1,
    'common'
  ),
  T(
    'origin-first-read',
    'origin',
    'single',
    '翻开第一页',
    '读完第一篇文章',
    'articlesRead',
    1,
    'common'
  ),
  T(
    'origin-first-ac',
    'origin',
    'single',
    '首战告捷',
    '第一道算法题提交通过',
    'algoSolved',
    1,
    'common'
  ),

  T(
    'reader-1',
    'reader',
    'bronze',
    '小书虫',
    '读过 10 篇文章',
    'articlesRead',
    10,
    'common'
  ),
  T(
    'reader-2',
    'reader',
    'silver',
    '书虫',
    '读过 50 篇文章',
    'articlesRead',
    50,
    'rare'
  ),
  T(
    'reader-3',
    'reader',
    'gold',
    '大书虫',
    '读过 150 篇文章',
    'articlesRead',
    150,
    'epic'
  ),
  T(
    'reader-4',
    'reader',
    'diamond',
    '行走的图书馆',
    '读过 300 篇文章',
    'articlesRead',
    300,
    'legendary'
  ),

  T(
    'streak-1',
    'streak',
    'bronze',
    '说到做到',
    '连续学习 3 天',
    'longestStreak',
    3,
    'common'
  ),
  T(
    'streak-2',
    'streak',
    'silver',
    '一周全勤',
    '连续学习 7 天',
    'longestStreak',
    7,
    'rare'
  ),
  T(
    'streak-3',
    'streak',
    'gold',
    '月度全勤',
    '连续学习 30 天',
    'longestStreak',
    30,
    'epic'
  ),
  T(
    'streak-4',
    'streak',
    'diamond',
    '百日打卡',
    '连续学习 100 天',
    'longestStreak',
    100,
    'legendary'
  ),

  T(
    'solver-1',
    'solver',
    'bronze',
    '刷题新手',
    '通过 10 道算法题',
    'algoSolved',
    10,
    'rare'
  ),
  T(
    'solver-2',
    'solver',
    'silver',
    '刷题熟手',
    '通过 50 道算法题',
    'algoSolved',
    50,
    'epic'
  ),
  T(
    'solver-3',
    'solver',
    'gold',
    '刷题高手',
    '通过 150 道算法题',
    'algoSolved',
    150,
    'epic'
  ),
  T(
    'solver-4',
    'solver',
    'diamond',
    '刷题大神',
    '通过 300 道算法题',
    'algoSolved',
    300,
    'legendary'
  ),
  T(
    'solver-hard',
    'solver',
    'single',
    '啃下硬骨头',
    '第一道困难题通过',
    'hardSolved',
    1,
    'rare'
  ),

  // 2026-12-09 owner：央国企 / 考公刷题对齐平台徽章；按「最近一次答对」的题数算
  T(
    'qbank-1',
    'qbank',
    'bronze',
    '笔试新兵',
    '做对 10 道笔试题',
    'qbankCorrect',
    10,
    'common'
  ),
  T(
    'qbank-2',
    'qbank',
    'silver',
    '笔试熟手',
    '做对 100 道笔试题',
    'qbankCorrect',
    100,
    'rare'
  ),
  T(
    'qbank-3',
    'qbank',
    'gold',
    '笔试高手',
    '做对 500 道笔试题',
    'qbankCorrect',
    500,
    'epic'
  ),
  T(
    'qbank-4',
    'qbank',
    'diamond',
    '笔试王者',
    '做对 1500 道笔试题',
    'qbankCorrect',
    1500,
    'legendary'
  ),

  T(
    'interview-1',
    'interview',
    'bronze',
    '面经爱好者',
    '读过 10 篇面经',
    'interviewRead',
    10,
    'common'
  ),
  T(
    'interview-2',
    'interview',
    'silver',
    '面经通',
    '读过 50 篇面经',
    'interviewRead',
    50,
    'rare'
  ),
  T(
    'interview-3',
    'interview',
    'gold',
    '面经百科',
    '读过 150 篇面经',
    'interviewRead',
    150,
    'epic'
  ),

  T(
    'quiz-10',
    'quiz',
    'single',
    '爱做练习',
    '做 10 次练一练',
    'quizzes',
    10,
    'common'
  ),
  T(
    'quiz-perfect',
    'quiz',
    'single',
    '满分选手',
    '一次练一练全部答对',
    'quizPerfect',
    1,
    'rare'
  ),

  T(
    'mastery-1',
    'mastery',
    'bronze',
    '学会了',
    '标记掌握 10 篇',
    'mastered',
    10,
    'rare'
  ),
  T(
    'mastery-2',
    'mastery',
    'silver',
    '学得扎实',
    '标记掌握 50 篇',
    'mastered',
    50,
    'epic'
  ),
  T(
    'mastery-3',
    'mastery',
    'gold',
    '小学霸',
    '标记掌握 150 篇',
    'mastered',
    150,
    'epic'
  ),

  T(
    'project-1',
    'project',
    'single',
    '第一个作品',
    '第一个实战项目通过评审',
    'projectsPassed',
    1,
    'epic'
  ),
  T(
    'project-3',
    'project',
    'single',
    '作品集',
    '3 个实战项目通过评审',
    'projectsPassed',
    3,
    'legendary'
  ),
  T(
    'project-cohort',
    'project',
    'single',
    '同期毕业',
    '完成一期同期挑战',
    'cohortDone',
    1,
    'epic'
  ),

  T(
    'iris-first',
    'iris',
    'single',
    '你好 Iris',
    '第一次向 Iris 提问',
    'irisChats',
    1,
    'common'
  ),
  T(
    'iris-100',
    'iris',
    'single',
    'Iris 的老朋友',
    '和 Iris 累计 100 条对话',
    'irisMessages',
    100,
    'rare'
  ),

  T(
    'member-join',
    'member',
    'single',
    '欢迎加入',
    '成为 Agent Journey 会员',
    'memberPaid',
    1,
    'rare',
    { memberOnly: true }
  ),
  T(
    'member-30',
    'member',
    'bronze',
    '常客',
    '会员满 30 天',
    'memberDays',
    30,
    'rare',
    { memberOnly: true }
  ),
  T(
    'member-180',
    'member',
    'silver',
    '老朋友',
    '会员满 180 天',
    'memberDays',
    180,
    'epic',
    { memberOnly: true }
  ),
  T(
    'member-365',
    'member',
    'diamond',
    '一年挚友',
    '会员满 365 天',
    'memberDays',
    365,
    'legendary',
    { memberOnly: true }
  ),

  T(
    'invite-1',
    'invite',
    'single',
    '带朋友来',
    '邀请 1 位朋友注册',
    'invites',
    1,
    'rare'
  ),
  T(
    'invite-5',
    'invite',
    'single',
    '呼朋引伴',
    '邀请 5 位朋友注册',
    'invites',
    5,
    'epic'
  ),

  T(
    'rank-top10',
    'rank',
    'silver',
    '榜上有名',
    '进入学习榜或刷题榜前 10',
    'bestRank',
    10,
    'epic'
  ),
  T(
    'rank-first',
    'rank',
    'gold',
    '第一名',
    '拿到学习榜或刷题榜第一',
    'bestRank',
    1,
    'legendary'
  ),

  T(
    'hidden-night-owl',
    'hidden',
    'single',
    '夜猫子',
    '有 5 天在深夜 23 点到凌晨 4 点学习',
    'nightDays',
    5,
    'rare',
    { hidden: true }
  ),
  T(
    'hidden-early-bird',
    'hidden',
    'single',
    '早起鸟',
    '有 5 天在清晨 5 点到 7 点学习',
    'earlyDays',
    5,
    'rare',
    { hidden: true }
  ),
  T(
    'hidden-polymath',
    'hidden',
    'single',
    '多面手',
    '4 个以上板块都读过文章',
    'modulesRead',
    4,
    'epic',
    { hidden: true }
  ),
  T(
    'hidden-anniversary',
    'hidden',
    'single',
    '一周年',
    '注册满一年',
    'accountDays',
    365,
    'epic',
    { hidden: true }
  ),
];

export const BADGE_MAP = new Map(BADGES.map(b => [b.id, b]));

export type BadgeMetrics = Record<BadgeMetric, number>;

export const EMPTY_METRICS: BadgeMetrics = {
  signedUp: 0,
  articlesRead: 0,
  interviewRead: 0,
  modulesRead: 0,
  longestStreak: 0,
  algoSolved: 0,
  qbankCorrect: 0,
  hardSolved: 0,
  quizzes: 0,
  quizPerfect: 0,
  mastered: 0,
  projectsPassed: 0,
  cohortDone: 0,
  irisChats: 0,
  irisMessages: 0,
  memberPaid: 0,
  memberDays: 0,
  invites: 0,
  bestRank: 0,
  nightDays: 0,
  earlyDays: 0,
  accountDays: 0,
};

/** 是否达标。bestRank：0 表示未上榜，名次越小越好 */
export function meets(def: BadgeDef, m: Partial<BadgeMetrics>): boolean {
  const v = Number(m[def.metric] || 0);
  if (def.metric === 'bestRank') return v > 0 && v <= def.threshold;
  return v >= def.threshold;
}

/** 进度：{ current, target }，给徽章墙的进度条用（bestRank 只有达标 / 未达标） */
export function progressOf(
  def: BadgeDef,
  m: Partial<BadgeMetrics>
): { current: number; target: number } {
  const v = Number(m[def.metric] || 0);
  if (def.metric === 'bestRank')
    return { current: meets(def, m) ? 1 : 0, target: 1 };
  return { current: Math.min(v, def.threshold), target: def.threshold };
}

/** 本次新达标、还没发过的徽章 */
export function newlyEarned(
  m: Partial<BadgeMetrics>,
  owned: Set<string>
): BadgeDef[] {
  return BADGES.filter(b => !owned.has(b.id) && meets(b, m));
}

/** 一组「北京时间日期」里最长的连续天数 */
export function longestRun(days: Iterable<string>): number {
  const sorted = [...new Set(days)].filter(Boolean).sort();
  let best = 0;
  let run = 0;
  let prev = 0;
  for (const d of sorted) {
    const t = Date.parse(`${d}T00:00:00Z`);
    if (!Number.isFinite(t)) continue;
    run = prev && t - prev === 86400000 ? run + 1 : 1;
    if (run > best) best = run;
    prev = t;
  }
  return best;
}

/** 北京时间的小时（0-23） */
export function bjHour(d: Date | string | number): number {
  return new Date(new Date(d).getTime() + 8 * 3600 * 1000).getUTCHours();
}

/** 给前端的公开字段（不带判定细节以外的东西；隐藏且未获得的抹掉名字和条件） */
export function publicBadge(def: BadgeDef, earned: boolean) {
  const masked = def.hidden && !earned;
  return {
    id: def.id,
    series: def.series,
    tier: def.tier,
    rarity: def.rarity,
    hidden: !!def.hidden,
    memberOnly: !!def.memberOnly,
    name: masked ? '???' : def.name,
    desc: masked ? '隐藏徽章，达成条件后揭晓' : def.desc,
  };
}

export const MAX_WORN = 3;
