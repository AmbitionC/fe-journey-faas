/**
 * 上线冲刺营（第一期）：报名意向登记的规则与配置。
 *
 * 第一期从没办过，所以页面上能拿来做「从众 / 稀缺」的只有真实数字：
 * 真实登记人数、真实名额上限、真实截止时间。往期期数、往期 offer 人数、学员评价一概没有，
 * 也不许编（广告法第 28 条：虚构使用效果、用户评价属虚假广告）。
 *
 * 登记人数在凑够 SHOW_COUNT_MIN 之前不展示（个位数摆出来是反向社会证明）。
 */

export interface BootcampCohort {
  slug: string;
  name: string;
  /** 开营 / 结营（北京时间日期） */
  startDate: string;
  endDate: string;
  weeks: number;
  /** 各版本名额上限（带做项目、模拟面试都要真人投入，人多了做不过来） */
  seats: Record<PlanKey, number>;
  /** 意向登记截止（北京时间，含当天） */
  intentDeadline: string;
  /** 价格还没定时为 null，页面写「价格待公布」 */
  priceCents: number | null;
}

export const COHORT: BootcampCohort = {
  slug: 'sprint-2027-01',
  name: '研发工程师上线冲刺营 · 第一期',
  startDate: '2027-01-04',
  endDate: '2027-01-31',
  weeks: 4,
  seats: { standard: 30, guarantee: 5 },
  intentDeadline: '2026-12-31',
  priceCents: null,
};

/** 登记人数达到这个数才在页面上展示 */
export const SHOW_COUNT_MIN = 10;

export type PlanKey = 'standard' | 'guarantee';

export const OPTIONS = {
  plan: {
    standard: '参与版',
    guarantee: '1 对 1 冲刺版（需审核）',
  },
  degree: {
    bachelor: '本科',
    master: '硕士',
    phd: '博士',
    other: '其他',
  },
  stage: {
    grad2027: '27 届应届生',
    grad2028: '28 届及以后在校生',
    working: '已工作，想跳槽 / 转岗',
    other: '其他',
  },
  direction: {
    agent: 'Agent 开发',
    llm_app: '大模型应用',
    backend: '后端开发',
    undecided: '还没想好',
  },
  level: {
    starter: '刚入门，基础还在补',
    basics: '学过基础，没像样的项目',
    project: '有项目，没怎么面过',
    interviewing: '正在面试，想提高通过率',
  },
  needs: {
    project: '带做一个能写进简历的项目',
    mock: '模拟面试 + 逐题复盘',
    resume: '简历修改',
    plan: '4 周学习计划和督学',
    algo: '算法题陪刷',
  },
  hours: {
    lt5: '每周 5 小时以内',
    h5_10: '每周 5–10 小时',
    h10_20: '每周 10–20 小时',
    gt20: '每周 20 小时以上',
  },
  budget: {
    lt199: '¥199 以内',
    b199_499: '¥199–499',
    b500_999: '¥500–999',
    gt1000: '¥1000 以上',
    unknown: '先看内容再说',
  },
} as const;

export const STATUSES = {
  new: '新登记',
  contacted: '已联系',
  confirmed: '确认参加',
  dropped: '不参加',
} as const;

export type OptionGroup = keyof typeof OPTIONS;
export type IntentStatus = keyof typeof STATUSES;

export interface IntentInput {
  plan?: string;
  school?: string;
  degree?: string;
  projectBrief?: string;
  resumeLink?: string;
  wechat?: string;
  stage?: string;
  direction?: string;
  level?: string;
  needs?: string[];
  hours?: string;
  budget?: string;
  note?: string;
}

export interface CleanIntent {
  plan: PlanKey;
  /** 保障版审核用：学校、学历、项目经历、简历链接（参与版可不填） */
  school: string | null;
  degree: string | null;
  projectBrief: string | null;
  resumeLink: string | null;
  wechat: string | null;
  stage: string;
  direction: string;
  level: string;
  needs: string[];
  hours: string | null;
  budget: string | null;
  note: string | null;
}

const has = (g: OptionGroup, v: unknown): v is string =>
  typeof v === 'string' && Object.prototype.hasOwnProperty.call(OPTIONS[g], v);

/** 微信号：6–20 位，字母开头，字母数字下划线减号；也接受手机号 */
export function cleanWechat(v: unknown): string | null | 'invalid' {
  const s = String(v ?? '').trim();
  if (!s) return null;
  if (/^[a-zA-Z][-_a-zA-Z0-9]{5,19}$/.test(s) || /^1\d{10}$/.test(s)) return s;
  return 'invalid';
}

/** 校验并规整表单；返回错误文案或干净数据 */
export function cleanIntent(
  body: IntentInput | null | undefined
): { ok: true; value: CleanIntent } | { ok: false; error: string } {
  const b = body || {};
  const plan: PlanKey = b.plan === 'guarantee' ? 'guarantee' : 'standard';
  const text = (v: unknown, max: number) =>
    String(v ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, max);
  const school = text(b.school, 40) || null;
  const degree = has('degree', b.degree) ? b.degree : null;
  const projectBrief = text(b.projectBrief, 500) || null;
  let resumeLink = text(b.resumeLink, 300) || null;
  if (resumeLink && !/^https?:\/\/\S+$/i.test(resumeLink))
    return { ok: false, error: '简历链接要以 http(s):// 开头（网盘或在线文档的分享链接）' };
  if (plan === 'guarantee') {
    if (!school) return { ok: false, error: '保障版要审核，请填一下学校' };
    if (!degree) return { ok: false, error: '保障版要审核，请选一下学历' };
    if (!projectBrief || projectBrief.length < 20)
      return {
        ok: false,
        error: '保障版要审核，请用至少 20 个字写写你做过的项目或实习',
      };
  }
  if (!resumeLink) resumeLink = null;
  const wechat = cleanWechat(b.wechat);
  if (wechat === 'invalid')
    return { ok: false, error: '微信号格式不对（6–20 位，字母开头），不填就用注册手机号联系你' };
  if (!has('stage', b.stage)) return { ok: false, error: '请选一下你现在的阶段' };
  if (!has('direction', b.direction)) return { ok: false, error: '请选一下想投的方向' };
  if (!has('level', b.level)) return { ok: false, error: '请选一下你现在的准备程度' };
  const needs = Array.from(
    new Set((Array.isArray(b.needs) ? b.needs : []).filter(n => has('needs', n)))
  ) as string[];
  if (!needs.length) return { ok: false, error: '最想要的帮助至少选一项' };
  const opt = (g: OptionGroup, v: unknown) => (has(g, v) ? v : null);
  const note = text(b.note, 300);
  return {
    ok: true,
    value: {
      plan,
      school,
      degree,
      projectBrief,
      resumeLink,
      wechat,
      stage: b.stage,
      direction: b.direction,
      level: b.level,
      needs,
      hours: opt('hours', b.hours),
      budget: opt('budget', b.budget),
      note: note || null,
    },
  };
}

/** 北京时间今天 YYYY-MM-DD */
export function bjToday(now = new Date()): string {
  return new Date(now.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

/** 意向登记是否已截止（截止日当天仍可登记） */
export function intentClosed(c: BootcampCohort, now = new Date()): boolean {
  return bjToday(now) > c.intentDeadline;
}

/** 截止前还剩几天（含今天；已截止为 0） */
export function daysLeft(c: BootcampCohort, now = new Date()): number {
  const today = Date.parse(bjToday(now) + 'T00:00:00Z');
  const end = Date.parse(c.intentDeadline + 'T00:00:00Z');
  return Math.max(0, Math.round((end - today) / 86400000) + 1);
}

/** 对外展示的登记人数：不到门槛给 null（页面就不展示这个数） */
export function publicCount(n: number): number | null {
  return n >= SHOW_COUNT_MIN ? n : null;
}

/**
 * 一对一咨询 / 模拟面试的意向登记（2026-12-14 owner）：服务页上这张卡已约满，
 * 先挂一个「报名」收意向，看有没有必要单独做这块。和冲刺营共用 bootcamp_intent 表，
 * 用 cohort = CONSULT.slug 区分；不设截止、不对外展示人数。
 */
export const CONSULT = {
  slug: 'consult-1v1',
  name: '一对一咨询 / 模拟面试',
} as const;

export const CONSULT_OPTIONS = {
  stage: OPTIONS.stage,
  needs: {
    mock: '模拟面试 + 逐题复盘',
    resume: '简历一对一修改',
    project: '项目把关和讲法',
    career: '求职方向和规划',
  },
  budget: {
    lt99: '每次 ¥99 以内',
    b99_199: '每次 ¥99–199',
    b200_399: '每次 ¥200–399',
    gt400: '每次 ¥400 以上',
    unknown: '先看内容再说',
  },
} as const;

/** 一对一咨询的报名表：阶段和想要的帮助必填，价位、微信、留言选填 */
export function cleanConsult(
  body: IntentInput | null | undefined
): { ok: true; value: CleanIntent } | { ok: false; error: string } {
  const b = body || {};
  const in_ = (g: keyof typeof CONSULT_OPTIONS, v: unknown): v is string =>
    typeof v === 'string' &&
    Object.prototype.hasOwnProperty.call(CONSULT_OPTIONS[g], v);
  if (!in_('stage', b.stage)) return { ok: false, error: '请选一下你现在的阶段' };
  const needs = Array.from(
    new Set((Array.isArray(b.needs) ? b.needs : []).filter(n => in_('needs', n)))
  ) as string[];
  if (!needs.length) return { ok: false, error: '想要的帮助至少选一项' };
  const wechat = cleanWechat(b.wechat);
  if (wechat === 'invalid')
    return { ok: false, error: '微信号格式不对（6–20 位，字母开头），不填就用注册手机号联系你' };
  const note = String(b.note ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  return {
    ok: true,
    value: {
      plan: 'standard',
      school: null,
      degree: null,
      projectBrief: null,
      resumeLink: null,
      wechat,
      stage: b.stage,
      direction: '',
      level: '',
      needs,
      hours: null,
      budget: in_('budget', b.budget) ? b.budget : null,
      note: note || null,
    },
  };
}
