/**
 * 题库（央国企校招 soe / 考公 civil）的纯逻辑：题目对外形状、每日免费额度、选题。
 *
 * 题目来自 owner 买到的汇编卷/千题册，resource 仓 qbank/<track>/<slug>.json（skill: qbank-onlining）。
 * 答案和解析只在作答之后由服务端返回，列表接口永远不下发，免得非会员绕过额度直接看答案。
 *
 * 免费额度（owner 2026-12-09）：非会员每天最多做 10 道新题（两个赛道合计，北京时间零点重置）；
 * 做过的题随时重做、看解析，不再占额度。会员不限。游客不能作答（服务端判题需要身份）。
 */

export const QBANK_TRACKS = ['soe', 'civil'] as const;
export type QbankTrack = (typeof QBANK_TRACKS)[number];
export const QBANK_DAILY_FREE = 10;
/** 非会员每天主观题 AI 打分次数（模型有成本；会员不限） */
export const QBANK_FREE_GRADES = 1;
/** 一次最多取多少道题（随机练习 / 整卷） */
export const QBANK_MAX_PICK = 200;

export interface QbankQuestion {
  id: string;
  no: number;
  module: string;
  type: string;
  point: string;
  difficulty: number;
  stem: string;
  options: Record<string, string>;
  answer: string;
  analysis: string;
  figs: string[];
  material: string | null;
  /** 主观题（申论 / 议论文 / 公文 / 英语写作 / 翻译）：没有选项，作答后 AI 打分，见 qbankOpen.ts */
  kind?: 'choice' | 'open';
  genre?: string;
  /** 字数要求，题干没写为 null */
  limit?: number | null;
  /** 标准答案或范文（带出处）；找不到为 null，打分时按通用维度并生成 AI 推荐答案 */
  reference?: { text: string; source: string } | null;
}

export const isOpen = (q: Pick<QbankQuestion, 'kind'>) => q.kind === 'open';

export interface QbankPaper {
  slug: string;
  track: string;
  company: string;
  short: string;
  title: string;
  sourceLabel: string;
  count: number;
  updatedAt: string;
  materials: Record<string, { text: string; figs: string[] }>;
  questions: QbankQuestion[];
}

export interface QbankIndexEntry {
  slug: string;
  short: string;
  title: string;
  count: number;
}

export const isTrack = (v: unknown): v is QbankTrack =>
  typeof v === 'string' && (QBANK_TRACKS as readonly string[]).includes(v);

export const SLUG_RE = /^[a-z0-9-]{2,40}$/;
export const QID_RE = /^[a-z0-9-]{2,40}-\d{3,4}$/;
export const CHOICE_RE = /^[A-H]{1,8}$/;

/** 题目 id → 卷子 slug（id 形如 csair-031；千题册按题型分段用四位，如 pdtl-1001） */
export const paperOf = (qid: string): string => qid.replace(/-\d{3,4}$/, '');

/** 多选答案按字母排序后比较 */
export const normChoice = (c: string): string =>
  [...new Set(c.toUpperCase().split(''))].sort().join('');

export function isCorrect(q: Pick<QbankQuestion, 'answer'>, choice: string) {
  return normChoice(choice) === normChoice(q.answer);
}

/** 列表里下发的形状：没有答案和解析 */
export function publicQuestion(q: QbankQuestion) {
  const { answer, analysis, reference, ...rest } = q;
  return {
    ...rest,
    kind: isOpen(q) ? ('open' as const) : ('choice' as const),
    multi: !isOpen(q) && normChoice(answer).length > 1,
  };
}

export interface AnswerQuotaDecision {
  allowed: boolean;
  /** 本题是否新占一个额度 */
  consumes: boolean;
  used: number;
  quota: number | null;
}

/**
 * @param usedToday 今天已经新做的题数（两赛道合计）
 * @param answeredBefore 这道题以前做过（含今天）
 */
export function decideAnswer(
  member: boolean,
  usedToday: number,
  answeredBefore: boolean
): AnswerQuotaDecision {
  if (member)
    return {
      allowed: true,
      consumes: !answeredBefore,
      used: usedToday,
      quota: null,
    };
  if (answeredBefore)
    return {
      allowed: true,
      consumes: false,
      used: usedToday,
      quota: QBANK_DAILY_FREE,
    };
  if (usedToday < QBANK_DAILY_FREE)
    return {
      allowed: true,
      consumes: true,
      used: usedToday + 1,
      quota: QBANK_DAILY_FREE,
    };
  return {
    allowed: false,
    consumes: false,
    used: usedToday,
    quota: QBANK_DAILY_FREE,
  };
}

export interface PickFilter {
  paper?: string;
  module?: string;
  type?: string;
  point?: string;
}

export function matches(q: QbankQuestion, f: PickFilter): boolean {
  if (f.paper && paperOf(q.id) !== f.paper) return false;
  if (f.module && q.module !== f.module) return false;
  if (f.type && q.type !== f.type) return false;
  if (f.point && q.point !== f.point) return false;
  return true;
}

/** 确定性洗牌（seed 相同顺序相同，翻页不乱） */
export function shuffle<T>(arr: T[], seed: number): T[] {
  const a = arr.slice();
  let s = seed >>> 0 || 1;
  for (let i = a.length - 1; i > 0; i--) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    const j = s % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * 资料题（共用一段资料）要连着出：随机练习时以资料组为单位洗牌，组内保持题号顺序。
 */
export function groupShuffle(
  qs: QbankQuestion[],
  seed: number
): QbankQuestion[] {
  const groups = new Map<string, QbankQuestion[]>();
  for (const q of qs) {
    const k = q.material || q.id;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(q);
  }
  return shuffle([...groups.values()], seed).flat();
}

/** 模块 → 题型 → 考点 的题量树 */
export function countTree(qs: QbankQuestion[]) {
  const tree: Record<string, Record<string, Record<string, number>>> = {};
  for (const q of qs) {
    ((tree[q.module] ||= {})[q.type] ||= {})[q.point] =
      (tree[q.module][q.type][q.point] || 0) + 1;
  }
  return tree;
}

/** 校验发布文件的基本形状，坏文件整卷不用（不让一题坏数据把页面搞挂） */
export function validPaper(p: any): p is QbankPaper {
  if (
    !p ||
    typeof p !== 'object' ||
    !SLUG_RE.test(p.slug) ||
    !Array.isArray(p.questions)
  )
    return false;
  return p.questions.every(
    (q: any) =>
      q &&
      QID_RE.test(q.id) &&
      typeof q.stem === 'string' &&
      q.options &&
      typeof q.options === 'object' &&
      (q.kind === 'open' || CHOICE_RE.test(q.answer || '')) &&
      typeof (q.analysis ?? '') === 'string'
  );
}
