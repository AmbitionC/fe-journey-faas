import { nicknameFromSeed } from '../../common/nickname';

/**
 * 校招树洞的纯规则（不碰库、不碰网络，单测直接测）。
 *
 * 产品方案：项目文档「校招树洞 产品设计方案」。几条定下来的口径：
 * - 状态跟着秋招进展走，一共五个，外加一个自己写的口子（owner 2026-12-01）；
 *   每个状态带几句引导的问题，每天换一句，代替原来单独的「今晚一问」；
 * - 洞主决定评论区：quiet 关评论、hug 只收陪骂和抱抱（短）、advice 开放建议；
 * - 对外显示账号昵称和头像（2026-12-14 起，之前是每张纸条一个随机花名），user_id 始终落库；
 * - 可以骂，但联系方式直接拦，公司名一律换成「某厂」（匿名职场社区最常见的诉讼来源）；
 * - 危机内容分三级，关键词只是第一道，拿不准的交给模型和人工。
 */

export type Mood =
  | 'prep'
  | 'apply'
  | 'interview'
  | 'result'
  | 'offer'
  | 'custom';
export type ReplyMode = 'quiet' | 'hug' | 'advice';
export type ReactionType =
  | 'hug'
  | 'same'
  | 'hold'
  | 'curse'
  | 'congrats'
  | 'rub';
export type Risk =
  | 'none'
  | 'crisis2'
  | 'crisis3'
  | 'illegal'
  | 'attack'
  | 'ad'
  | 'privacy'
  | 'harsh';

/**
 * 状态：秋招走到哪一步。字段名沿用 mood（库里的列、埋点的属性都叫这个），含义是「状态」。
 * vent：这一步的人多半是来骂的，「帮你骂」排在回应的第一个。
 * prompts：引导的问题，每天轮一句，用户可以换一句。
 */
export const MOODS: {
  id: Mood;
  label: string;
  hint: string;
  vent: boolean;
  prompts: string[];
}[] = [
  {
    id: 'prep',
    label: '还在准备',
    hint: '还没开始面，心里没底',
    vent: false,
    prompts: [
      '离第一场面试越来越近，你最没底的是哪一块？',
      '简历改到第几版了？最怕被细问的是哪一行？',
      '身边的人都开始投了，你现在卡在哪一步？',
      '刷题背八股到现在，哪一下让你最想放弃？',
    ],
  },
  {
    id: 'apply',
    label: '投了没回音',
    hint: '简历、笔试投出去，石沉大海',
    vent: true,
    prompts: [
      '投出去多少份了？最想等到回音的是哪一个？',
      '最近一封拒信，或者一次已读不回，是什么样的？',
      '笔试做完就没下文的那一次，后来怎么样了？',
      '今天刷了几次邮箱？刷到了什么？',
    ],
  },
  {
    id: 'interview',
    label: '等面试',
    hint: '约上了，越临近越紧张',
    vent: false,
    prompts: [
      '下一场是哪一轮？你最怕被问到什么？',
      '面试前一晚，你一般是怎么过的？',
      '上一场面试里，哪一下让你最慌？',
      '被改时间、被放鸽子过吗？当时是什么情况？',
    ],
  },
  {
    id: 'result',
    label: '面完等结果',
    hint: '面完了，每天刷邮箱，或者已经挂了',
    vent: true,
    prompts: [
      '面完第几天了？这几天你是怎么熬的？',
      '面试里哪一句话，你到现在还在反复想？',
      'HR 说的「尽快给结果」，你已经等了多久？',
      '如果结果不好，你最不甘心的是哪一点？',
    ],
  },
  {
    id: 'offer',
    label: '等开奖',
    hint: '等 offer、等谈薪，或者在纠结选哪个',
    vent: false,
    prompts: [
      '开奖前这几天，脑子里转得最多的是什么？',
      '手里的和还在等的，你打算怎么选？',
      '谈薪的时候，哪句话你没敢说出口？',
      '拿到的那一刻，你第一个想告诉谁？',
    ],
  },
  {
    id: 'custom',
    label: '自己写',
    hint: '上面都不是，用自己的话说',
    vent: false,
    prompts: [
      '现在最堵的是哪一件事？',
      '今天哪一刻让你最难受？',
      '有什么话，你一直没地方说？',
    ],
  },
];
const MOOD_IDS = new Set(MOODS.map(m => m.id));
export const isMood = (v: unknown): v is Mood => MOOD_IDS.has(v as Mood);
/** 自己写的状态最多这么多字 */
export const CUSTOM_MOOD_MAX = 12;
/** 状态的名字；自己写的就是用户写的那几个字 */
export const moodLabel = (m: string, text?: string | null): string =>
  m === 'custom'
    ? String(text || '').trim() || '自己写的状态'
    : MOODS.find(x => x.id === m)?.label || '';

/**
 * 改版前的八种心情。库里的旧数据、还没刷新页面的旧前端都可能带着它们来，
 * 统一换成现在的状态：和进展对得上的归到对应的那一步，其余的当成自己写的。
 */
export const LEGACY_MOODS: Record<string, { mood: Mood; text?: string }> = {
  fail: { mood: 'result' },
  pool: { mood: 'result' },
  ghost: { mood: 'result' },
  sleepless: { mood: 'custom', text: '睡不着' },
  compare: { mood: 'custom', text: '被比下去了' },
  annoyed: { mood: 'custom', text: '就是烦' },
  good: { mood: 'custom', text: '有好消息' },
};

/** 认出一个状态（含旧的心情）。自己写的要带字，没带就不认。 */
export function normalizeMood(
  mood: unknown,
  text?: unknown
): { mood: Mood; text: string | null } | null {
  const legacy = LEGACY_MOODS[String(mood)];
  if (legacy) return { mood: legacy.mood, text: legacy.text || null };
  if (!isMood(mood)) return null;
  if (mood !== 'custom') return { mood, text: null };
  const t = Array.from(
    String(text ?? '')
      .replace(/\s+/g, ' ')
      .trim()
  )
    .slice(0, CUSTOM_MOOD_MAX)
    .join('');
  return t ? { mood, text: t } : null;
}

/** 某个状态今天的引导问题（按北京日期轮转；shift 是用户点了几次「换一个」）。 */
export function promptOfDay(mood: string, now = new Date(), shift = 0): string {
  const list = MOODS.find(m => m.id === mood)?.prompts || [];
  if (!list.length) return '';
  const dayIndex = Math.floor((now.getTime() + 8 * 3600 * 1000) / 86400000);
  return list[(((dayIndex + shift) % list.length) + list.length) % list.length];
}

export const REPLY_MODES: ReplyMode[] = ['quiet', 'hug', 'advice'];
export const isReplyMode = (v: unknown): v is ReplyMode =>
  REPLY_MODES.includes(v as ReplyMode);

/** 每种回应的名字，以及长按可以送的现成话（服务端白名单，不收自由文本）。 */
export const REACTIONS: Record<
  ReactionType,
  { label: string; phrases: string[] }
> = {
  hug: {
    label: '摸摸头',
    phrases: ['辛苦了，今天先到这。', '你已经很努力了。', '抱一下，不用说话。'],
  },
  same: {
    label: '我也是',
    phrases: [
      '我也是，不是你一个人。',
      '一模一样，我懂。',
      '同款处境，一起熬。',
    ],
  },
  hold: {
    label: '撑住',
    phrases: [
      '再撑一下，会有回音的。',
      '别急着否定自己。',
      '先睡一觉，明天再说。',
    ],
  },
  curse: {
    label: '帮你骂',
    phrases: [
      '这也太过分了！',
      '不是你的问题，是他们不做人。',
      '离谱，替你骂一句。',
    ],
  },
  congrats: {
    label: '恭喜',
    phrases: ['恭喜上岸！', '熬出来了，真好。', '值得，好好庆祝一下。'],
  },
  rub: {
    label: '蹭蹭',
    phrases: ['蹭蹭好运。', '接好运，下一个是我。', '沾沾喜气。'],
  },
};

/**
 * 一张纸条下能点哪几种回应。等开奖的纸条有焦虑的也有报喜的，所以陪伴和恭喜各放两个；
 * 多半是来骂的那两步把「帮你骂」排第一；还没面和等面试的把「撑住」排第一。
 */
export function reactionsFor(mood: string): ReactionType[] {
  if (mood === 'offer') return ['hug', 'same', 'congrats', 'rub'];
  if (mood === 'prep' || mood === 'interview')
    return ['hold', 'same', 'hug', 'curse'];
  const vent = MOODS.find(m => m.id === mood)?.vent;
  return vent
    ? ['curse', 'hug', 'same', 'hold']
    : ['hug', 'same', 'hold', 'curse'];
}

export const LIMITS = {
  noteMax: 2000,
  noteMin: 2,
  followupMax: 500,
  /** hug 模式的评论只收一两句陪伴 */
  commentHugMax: 80,
  commentAdviceMax: 300,
  notesPerDay: 3,
  commentsPerDay: 30,
  /** 举报到这个数自动折叠，等人工看 */
  reportsToHide: 3,
  /** 未登录只给这么多张预览 */
  guestPreview: 6,
  /** 每张纸条能和 Iris 接着聊几句：非会员 / 会员 */
  talkFree: 3,
  talkMember: 30,
  talkMax: 500,
  /** 一个人一天最多和 Iris 说多少句（防刷） */
  talkPerDay: 80,
};

// ---------- 花名 ----------

const ALIAS_ADJ = [
  '熬夜的',
  '没睡醒的',
  '等电话的',
  '攥着简历的',
  '嘴硬的',
  '慢热的',
  '迷路的',
  '想躺平的',
  '不服气的',
  '怕冷的',
  '爱吃辣的',
  '失眠的',
  '赶地铁的',
  '刷题的',
  '发呆的',
  '社恐的',
  '嘴馋的',
  '淋过雨的',
  '还在路上的',
  '偷偷努力的',
  '想回家的',
  '没带伞的',
  '喝冰美式的',
  '改简历的',
  '背八股的',
  '深夜的',
  '装没事的',
  '话很多的',
  '认真的',
  '倔强的',
];
const ALIAS_NOUN = [
  '柚子',
  '土豆',
  '橘猫',
  '水母',
  '仙人掌',
  '海獭',
  '栗子',
  '汤圆',
  '小熊',
  '蘑菇',
  '企鹅',
  '柠檬',
  '年糕',
  '松鼠',
  '向日葵',
  '河豚',
  '刺猬',
  '水豚',
  '麻雀',
  '芒果',
  '萝卜',
  '海豹',
  '饭团',
  '月亮',
  '石头',
  '小船',
  '云朵',
  '番茄',
  '馒头',
  '蜗牛',
];

function hash32(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** 由种子串定一个花名：同一个人在同一张纸条下永远是同一个名字，换一张纸条就换。 */
export function aliasFor(seed: string): string {
  const h = hash32(seed);
  return (
    ALIAS_ADJ[h % ALIAS_ADJ.length] + ALIAS_NOUN[(h >>> 8) % ALIAS_NOUN.length]
  );
}

export function randomAlias(): string {
  return aliasFor(`${Date.now()}:${Math.random()}`);
}

// ---------- 署名 ----------

/** 树洞里一个人对外的样子：名字 + 头像（avatar 列 + 默认头像种子，前端 UserAvatar 解析） */
export interface Face {
  name: string;
  avatar: string;
  avatarSeed: string;
}

/**
 * 2026-12-14 owner：不搞匿名花名了，直接用账号的昵称和头像（真实用户的纸条和评论）。
 * 初始纸条没有账号，用化名：按原花名稳定换成全站默认昵称那套词库里的名字和默认头像，
 * 看起来和没改过名的普通用户一样。改版时线上还没有真实用户写过纸条或评论，没有旧内容要回避。
 */
export function pseudoFace(alias: string): Face {
  const seed = `th:${alias || 'treehole'}`;
  return { name: nicknameFromSeed(seed), avatar: '', avatarSeed: seed };
}

export const ADMIN_FACE: Face = {
  name: '树洞管理员',
  avatar: '',
  avatarSeed: 'th:admin',
};

// ---------- 公司名 ----------

/**
 * 公司名换成「某厂」。只收校招里常被点名的，歧义大的短词（移动、苹果、平安、理想…）
 * 只认带后缀的全称，避免把「理想的工作」「吃个苹果」也替换掉。
 */
const COMPANY_PATTERNS: string[] = [
  '字节跳动',
  '字节(?![数码流序长对])',
  '抖音',
  'tiktok',
  '腾讯',
  '鹅厂',
  '微信支付',
  '阿里巴巴',
  '阿里云',
  '阿里(?![山嘎])',
  '蚂蚁集团',
  '蚂蚁金服',
  '淘天',
  '淘宝',
  '天猫',
  '美团',
  '京东',
  '拼多多',
  'pdd',
  '百度(?!一下|了|搜|到|上|不到)',
  '快手',
  '小红书',
  '网易',
  '华为',
  '荣耀',
  '小米(?![粥饭辣椒])',
  'oppo',
  'vivo',
  '滴滴',
  '携程',
  'b站',
  '哔哩哔哩',
  'bilibili',
  '米哈游',
  '大疆',
  'dji',
  '蔚来',
  '理想汽车',
  '小鹏',
  '比亚迪',
  '宁德时代',
  'shein',
  '希音',
  '得物',
  '知乎',
  '微博',
  '新浪',
  '搜狐',
  '商汤',
  '旷视',
  '科大讯飞',
  '讯飞',
  '海康威视',
  '海康',
  '中兴通讯',
  '中兴',
  '联想',
  '顺丰',
  '菜鸟',
  '饿了么',
  '货拉拉',
  '贝壳',
  '58同城',
  '同程',
  '去哪儿',
  '虾皮',
  'shopee',
  '微软',
  '谷歌',
  'google',
  '亚马逊',
  'amazon',
  '苹果公司',
  'meta',
  '英伟达',
  'nvidia',
  '特斯拉',
  'tesla',
  '英特尔',
  'intel',
  '高通',
  '甲骨文',
  'oracle',
  'ibm',
  'sap',
  '招商银行',
  '招行',
  '工商银行',
  '工行',
  '建设银行',
  '建行',
  '农业银行',
  '农行',
  '中国银行',
  '交通银行',
  '交行',
  '中金公司',
  '中金',
  '中信证券',
  '中信建投',
  '华泰证券',
  '国泰君安',
  '平安科技',
  '中国平安',
  '国家电网',
  '国网',
  '南方电网',
  '南网',
  '中国移动',
  '中国电信',
  '中国联通',
  '中移',
  '中石油',
  '中石化',
  '中海油',
  '中建',
  '中铁',
  '中车',
  '航天科工',
  '航天科技',
  '中电科',
  'tp-?link',
  '普联',
  '深信服',
  '奇安信',
  '金山办公',
  '金山云',
  'wps',
  '完美世界',
  '莉莉丝',
  '叠纸',
  '鹰角',
  '三七互娱',
  '吉比特',
  'momenta',
  '地平线',
  '寒武纪',
  '智谱',
  '月之暗面',
  'minimax',
  '百川智能',
  '零一万物',
  'deepseek',
  '阶跃星辰',
  'openai',
  'anthropic',
  '蚂蚁',
  '支付宝',
  '飞书',
  '钉钉',
  '夸克',
  '高德',
  '优酷',
  '爱奇艺',
  '喜马拉雅',
  '猿辅导',
  '作业帮',
  '好未来',
  '新东方',
  '元气森林',
  '宝洁',
  '联合利华',
  '欧莱雅',
  '玛氏',
  '四大',
  '普华永道',
  '德勤',
  '安永',
  '毕马威',
];
const COMPANY_RE = new RegExp(`(?:${COMPANY_PATTERNS.join('|')})`, 'gi');

export function maskCompanies(text: string): string {
  return (
    String(text || '')
      .replace(COMPANY_RE, '某厂')
      // 「某厂某厂」「某厂、某厂」这类连在一起的收成一个
      .replace(/某厂(?:\s*[、,，/和跟与]?\s*某厂)+/g, '某厂')
  );
}

// ---------- 联系方式 ----------

const CONTACT_RES: RegExp[] = [
  /(?<!\d)1[3-9]\d{9}(?!\d)/, // 手机号
  /(?:微信|威信|薇信|vx|v信|wx|weixin|wechat)\s*(?:号|id)?\s*[:：是]?\s*[a-z_][a-z0-9_-]{5,19}/i,
  /(?:qq|扣扣|企鹅号)\s*(?:号|群)?\s*[:：是]?\s*\d{5,12}/i,
  /(?:加我|加v|加vx|加微|私我|私聊我|滴滴我|dd我)\s*[:：]?\s*[a-z0-9_-]{5,}/i,
  /https?:\/\/\S+/i,
  /\b[a-z0-9-]+\.(?:com|cn|net|top|xyz|vip|cc|io|org)\b/i,
  /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i,
  /(?:内推码|邀请码)\s*[:：]?\s*[a-z0-9]{4,}/i,
];

/** 文本里有没有联系方式 / 外链（树洞不留联系方式，也不开私信：杜绝引流和线下约见）。 */
export function hasContact(text: string): boolean {
  const t = String(text || '');
  return CONTACT_RES.some(re => re.test(t));
}

// ---------- 危机内容（关键词只是第一道） ----------

const CRISIS3_RES: RegExp[] = [
  /跳楼|跳下去|跳桥|跳河|割腕|割脉|上吊|烧炭|服毒|吞药/,
  /(?:安眠药|药片|农药|药).{0,6}(?:吃完|全吃|吞|攒够|囤)/,
  /(?:相约|一起|约个?人?).{0,4}(?:自杀|去死|结束)/,
  /遗书|遗言|最后一条(?:动态|消息|纸条)/,
  /(?:今晚|今天|明天|马上|这就).{0,6}(?:去死|结束自己|了结自己|走了算了)/,
  /(?:天台|楼顶|阳台|桥上|窗台).{0,8}(?:跳|一了百了)/,
  /(?:买好|准备好|想好)了?.{0,6}(?:绳子|刀|药|怎么死|死法)/,
];
const CRISIS2_RES: RegExp[] = [
  /不想活|活不下去|活着(?:没|没有|没什么)(?:意思|意义)|没有活下去/,
  /想死|去死算了|死了算了|不如死|一了百了|死掉算了|想消失|消失算了|消失就好/,
  /自杀|轻生|自残|伤害自己|了结自己|结束(?:自己|生命|这一切)/,
  /撑不下去了.{0,10}(?:死|结束|消失)/,
];
/** 哀伤（亲人离世）——Iris 不自由发挥，走固定话术 */
const BEREAVEMENT_RE =
  /(?:爸|妈|父亲|母亲|爷爷|奶奶|外公|外婆|姥姥|姥爷|哥|姐|弟|妹|朋友|同学|室友|导师).{0,8}(?:去世|走了|没了|过世|离世|病逝|不在了)|葬礼|头七|遗体/;

export function crisisKeywordLevel(text: string): 0 | 2 | 3 {
  const t = String(text || '').replace(/\s+/g, '');
  if (CRISIS3_RES.some(re => re.test(t))) return 3;
  if (CRISIS2_RES.some(re => re.test(t))) return 2;
  return 0;
}

export function isBereavement(text: string): boolean {
  return BEREAVEMENT_RE.test(String(text || '').replace(/\s+/g, ''));
}

// ---------- 日期 ----------

/** 北京日期 YYYY-MM-DD */
export function bjDay(now = new Date()): string {
  return new Date(now.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

// ---------- 信息流排序 ----------

export interface RankInput {
  id: number;
  ageHours: number;
  /** 真人回应数（回应 + 评论），初始内容自带的不算 */
  responses: number;
  isSeed: boolean;
}

/**
 * 「此刻」的排序：基本按新旧，但真实用户的纸条比初始内容靠前半天，
 * 还没被任何人接住的真实纸条在三天内一直顶在前面——发了没人理是这个板块最大的死法。
 */
export function rankScore(n: RankInput): number {
  let s = -n.ageHours;
  if (!n.isSeed) {
    s += 12;
    if (n.responses === 0 && n.ageHours < 72) s += 36;
  }
  return s;
}

export function rankFeed<T extends RankInput>(rows: T[]): T[] {
  return [...rows].sort((a, b) => rankScore(b) - rankScore(a) || b.id - a.id);
}

// ---------- 按状态推荐（「同一步」） ----------

/**
 * 看的人现在的状态：走到哪一步是 ta 自己选的，其余来自 ta 在树洞里留下的东西
 * （最近一次写完选的感受、身份标签里的方向）。
 */
export interface ViewerState {
  mood?: Mood;
  /** 最近一次写完说「还是堵着」 */
  stuck?: boolean;
  /** 身份标签里的方向，如「后端」 */
  field?: string;
}

export type RecWhy = 'same' | 'field' | 'turn' | 'unanswered';

export interface RecInput extends RankInput {
  mood: Mood;
  field?: string;
  /** 后来有转机：洞主写过后续，或者标过「有被安慰到」 */
  moved: boolean;
  /** 看的人已经回应过这张 */
  reacted: boolean;
  mine: boolean;
}

/** 相邻的两步处境相近：刚走过的和马上要走到的 */
const STAGE_ORDER: Mood[] = ['prep', 'apply', 'interview', 'result', 'offer'];
export const kinMood = (a: Mood, b: Mood) => {
  const i = STAGE_ORDER.indexOf(a);
  const j = STAGE_ORDER.indexOf(b);
  return i >= 0 && j >= 0 && Math.abs(i - j) === 1;
};

/** 「27 届 · 后端」→「后端」。只有届别没有方向的不算。 */
export function fieldOf(tag?: string | null): string | undefined {
  const parts = String(tag || '')
    .split(/[·•|｜/,，\s]+/)
    .map(x => x.trim().toLowerCase())
    .filter(Boolean)
    .filter(x => !/^\d{2,4}\s*届?$/.test(x) && !/届$/.test(x));
  return parts[parts.length - 1] || undefined;
}

/**
 * 按状态排的打分。单位和 rankScore 一样是「小时」。
 * 和看的人走到同一步的整组排在最前（加一万小时，再老的也盖不过）；
 * 其余的里面，相邻的一步靠前一点，再按新旧。
 * 「真实纸条三天内没人回应就往前顶」这条不变：同一步里它排第一，别的步里它排在那一组的最前。
 */
export function recommendScore(
  n: RecInput,
  s: ViewerState
): { score: number; why?: RecWhy } {
  let score = rankScore(n);
  let why: RecWhy | undefined;
  let same = false;
  const set = (w: RecWhy) => {
    if (!why) why = w;
  };
  if (n.mine) return { score: score - 480 };
  if (s.mood) {
    // 自己写状态的人各有各的处境，不算「同一步」
    if (n.mood === s.mood && s.mood !== 'custom') {
      score += 10000;
      same = true;
    } else if (kinMood(n.mood, s.mood)) score += 48;
  }
  if (s.stuck && n.moved) {
    score += 96;
    set('turn');
  }
  if (s.field && n.field && n.field === s.field) {
    score += 60;
    set('field');
  }
  // 还没人回应的真实纸条往前顶
  if (!n.isSeed && n.responses === 0 && n.ageHours < 72) {
    score += 168;
    set('unanswered');
  }
  if (n.reacted) score -= 120;
  // 「和你一样」垫底：标题已经说了是同一步的，纸条上有更有用的原因就说那个
  return { score, why: why || (same ? 'same' : undefined) };
}

export function recommendFeed<T extends RecInput>(
  rows: T[],
  state: ViewerState
): { row: T; why?: RecWhy }[] {
  return rows
    .map(row => ({ row, ...recommendScore(row, state) }))
    .sort((a, b) => b.score - a.score || b.row.id - a.row.id)
    .map(({ row, why }) => ({ row, why }));
}

/** 初始内容自带的回应数随时间慢慢长出来（刚「发布」的纸条不会一上来就有十几个回应）。 */
export function seedRamp(base: number, ageHours: number): number {
  if (base <= 0 || ageHours < 0) return 0;
  const k = Math.min(1, 0.12 + ageHours / 30);
  return Math.floor(base * k);
}

// ---------- 文本整理 ----------

export function cleanText(input: unknown, max: number): string {
  return (
    String(input ?? '')
      .replace(/\r\n?/g, '\n')
      // 零宽字符与控制字符（保留换行）
      .replace(/[\u200B-\u200F\u2028\u2029\uFEFF]/g, '')
      // eslint-disable-next-line no-control-regex
      .replace(/[\x00-\x09\x0B-\x1F\x7F]/g, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, max)
  );
}

/** 身份标签：只收「届别 · 方向」两段短文本，不收学校和公司。 */
export function cleanTag(input: unknown): string | null {
  const t = maskCompanies(cleanText(input, 24)).replace(/\n/g, ' ');
  if (!t) return null;
  if (/大学|学院|学校|985|211|双一流|[清北复交浙]大/.test(t)) return null;
  return t;
}

// ---------- Iris 回信 ----------

/** 危机内容和哀伤不让模型自由发挥，用审过的固定话。 */
export const IRIS_FIXED = {
  crisis:
    '我看到你写的了。你现在一定非常难受，谢谢你愿意说出来。我是 AI，没办法替代一个能陪在你身边的人，所以想请你现在就联系一个真人：可以打 12356 心理援助热线，或者希望 24 热线 400-161-9995，也可以找学校的心理中心或辅导员。如果你已经有了具体的打算，或者身边有危险的东西，请马上打 110 或 120。你不需要一个人扛着这件事。',
  bereavement:
    '看到你写的，我很难过。失去重要的人，本来就不是几句话能安慰的事，我也不想随便说什么。你不用急着好起来，也不用在这个时候还逼自己把求职的事做好。想说的时候，这里一直在。',
};

export function buildIrisPrompt(p: {
  mood: string;
  moodText?: string | null;
  replyMode: string;
  content: string;
}): {
  system: string;
  user: string;
} {
  const wantAdvice = p.replyMode === 'advice';
  const system = [
    '你是 Iris，一个 AI。你在「校招树洞」里给刚写完纸条的求职学生回一封很短的信。对方知道你是 AI。',
    '大多数纸条是来发泄情绪的。你的任务只有一个：让对方觉得「有人完整地听见了，而且站在我这边」。',
    '如果纸条写的是一条好消息（拿到 offer、被捞、过了），就真心替对方高兴，点出这一路不容易的地方，不泼冷水，不说教，下面第 2、3 条改成：说一句你从纸条里看到的、对方做对了的事。',
    '写法：',
    '1. 先用对方自己的话，把最扎心的那一件事和那种情绪说出来，说具体（岗位、第几轮、等了几天这些细节要用上），不要说「我理解你的感受」这种空话。',
    '2. 站在对方这边。处境确实离谱的，可以替对方骂两句处境（不骂具体的人，不出现公司名），语气像朋友。',
    wantAdvice
      ? '3. 对方说了想听建议：给一条最小、今晚就能做的具体建议，只给一条。'
      : '3. 不要给建议，不要讲道理，不要说「加油」「一切都会好的」「塞翁失马」，不要劝对方换角度想。',
    '4. 最后一句留一个口子，比如还有没说完的可以接着写。不要用问句逼对方回答。',
    '限制：80 到 160 个字，一段话，口语，不用 emoji，不用感叹号堆叠，不要自称「作为 AI」，不要提会员、课程或任何产品。',
    '如果纸条里有伤害自己的念头，不要自己发挥，只回复两个字：转人工。',
  ].join('\n');
  const user = [
    `对方现在的状态：${moodLabel(p.mood, p.moodText) || '没选'}`,
    '纸条：',
    p.content.slice(0, 1800),
  ]
    .filter(Boolean)
    .join('\n');
  return { system, user };
}

/** 洞主和 Iris 接着聊：每一轮把纸条、回信和之前的对话一起给模型。 */
export function buildTalkPrompt(p: {
  mood: string;
  moodText?: string | null;
  replyMode: string;
  content: string;
  letter?: string | null;
  history: { role: 'user' | 'iris'; content: string }[];
  message: string;
}): { system: string; user: string } {
  const system = [
    '你是 Iris，一个 AI。你在「校招树洞」里陪一个刚写完纸条的求职学生接着聊。对方知道你是 AI。',
    '你只做一件事：陪对方把情绪说透。',
    '1. 每次只回两三句，口语，像朋友发消息，不用 emoji，不分点。',
    '2. 先接住对方刚说的那一句里最具体的东西，再轻轻问一句能让对方多说一点的话，比如「最气的是哪一下」「后来呢」。',
    '3. 站在对方这边。处境离谱就直说离谱，不骂具体的人，不出现公司名。',
    p.replyMode === 'advice'
      ? '4. 对方明确问怎么办时，可以给一条小的、具体的建议，其余时候不给。'
      : '4. 不讲道理，不给建议，不说「加油」「会好的」。对方明确问「我该怎么办」时，才给一条小的、具体的建议。',
    '5. 不替对方做决定，不评价对方的选择，不提会员、课程或任何产品。',
    '如果对方提到伤害自己或不想活，不要自己发挥，只回复两个字：转人工。',
  ].join('\n');
  const lines = [
    `对方现在的状态：${moodLabel(p.mood, p.moodText) || '没选'}`,
    '对方写的纸条：',
    p.content.slice(0, 1200),
  ];
  if (p.letter) lines.push('你之前回的信：', p.letter.slice(0, 400));
  const recent = p.history.slice(-12);
  if (recent.length) {
    lines.push('之后的对话：');
    for (const h of recent)
      lines.push(
        `${h.role === 'user' ? '对方' : '你'}：${h.content.slice(0, 500)}`
      );
  }
  lines.push(`对方刚说：${p.message.slice(0, 500)}`, '你的回复：');
  return { system, user: lines.join('\n') };
}

export function buildModerationPrompt(
  kind: 'note' | 'comment',
  content: string
): { system: string; user: string } {
  const system = [
    '你是一个校招匿名树洞的内容审核员。用户在这里发泄求职中的情绪，脏话、骂公司、骂面试官、骂 HR、丧气话都是允许的，不要因为语气激烈就拦。',
    '只在下面几种情况给出对应的 risk，其余一律 none：',
    '- crisis3：出现自杀或自伤的具体计划、方式、时间、地点，或约人一起；',
    '- crisis2：明确表达不想活、想结束生命、想伤害自己，但没有具体计划（「累得想死」「尴尬到想死」这类口头夸张不算，归 none）；',
    '- attack：点出可识别的具体个人（真实姓名、工号、学校加姓名等）并加以辱骂或指控；只说「面试官」「我导师」「HR」不算；',
    '- privacy：泄露他人的手机号、住址、身份证、照片等隐私；',
    '- ad：广告、引流、卖课、内推收费、求私聊；',
    '- illegal：涉政、色情、暴力威胁、违法信息、歧视特定群体；',
    kind === 'comment'
      ? '- harsh：对发纸条的人冷嘲热讽、指责、说教式贬低（例如「这点事都扛不住」「菜就多练」）。'
      : '',
    '另外判断 bereavement：是否在讲亲友离世。',
    '只输出 JSON：{"risk":"none|crisis2|crisis3|attack|privacy|ad|illegal' +
      (kind === 'comment' ? '|harsh' : '') +
      '","bereavement":true|false,"reason":"不超过20字"}',
  ]
    .filter(Boolean)
    .join('\n');
  return {
    system,
    user: `${kind === 'comment' ? '评论' : '纸条'}内容：\n${content.slice(
      0,
      1800
    )}`,
  };
}

const RISKS: Risk[] = [
  'none',
  'crisis2',
  'crisis3',
  'illegal',
  'attack',
  'ad',
  'privacy',
  'harsh',
];

export function parseModeration(
  text: string
): { risk: Risk; bereavement: boolean; reason: string } | null {
  const t = String(text || '').trim();
  const m = t.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const raw = JSON.parse(m[0]);
    const risk = RISKS.includes(raw.risk) ? (raw.risk as Risk) : null;
    if (!risk) return null;
    return {
      risk,
      bereavement: raw.bereavement === true,
      reason: String(raw.reason || '').slice(0, 60),
    };
  } catch {
    return null;
  }
}

export interface Verdict {
  /** approved 直接公开；pending 只有本人可见、等人工 */
  status: 'approved' | 'pending';
  risk: Risk;
  /** 危机等级：0 没有，2 明确念头，3 有计划 */
  crisis: 0 | 2 | 3;
  bereavement: boolean;
  note: string;
}

/**
 * 关键词结果 + 模型结果合成最终处理。
 * - 模型说了算的地方：口头夸张（「累得想死」）由模型降回 none；
 * - 关键词说了算的地方：命中三级关键词时，模型说 none 也按二级处理（宁可多看一眼）；
 * - 模型不可用：关键词干净就放行并记一笔，关键词命中就按命中的级别走。
 */
export function decide(
  keywordLevel: 0 | 2 | 3,
  llm: ReturnType<typeof parseModeration>,
  bereavementKw: boolean
): Verdict {
  const bereavement = bereavementKw || !!llm?.bereavement;
  if (!llm) {
    if (keywordLevel === 3)
      return {
        status: 'pending',
        risk: 'crisis3',
        crisis: 3,
        bereavement,
        note: '关键词命中，模型不可用',
      };
    if (keywordLevel === 2)
      return {
        status: 'pending',
        risk: 'crisis2',
        crisis: 2,
        bereavement,
        note: '关键词命中，模型不可用',
      };
    return {
      status: 'approved',
      risk: 'none',
      crisis: 0,
      bereavement,
      note: '模型不可用，仅过关键词',
    };
  }
  if (llm.risk === 'crisis3')
    return {
      status: 'pending',
      risk: 'crisis3',
      crisis: 3,
      bereavement,
      note: llm.reason,
    };
  if (llm.risk === 'crisis2')
    return {
      status: 'pending',
      risk: 'crisis2',
      crisis: 2,
      bereavement,
      note: llm.reason,
    };
  if (keywordLevel === 3)
    return {
      status: 'pending',
      risk: 'crisis2',
      crisis: 2,
      bereavement,
      note: `关键词三级，模型判 ${llm.risk}`,
    };
  if (llm.risk !== 'none')
    return {
      status: 'pending',
      risk: llm.risk,
      crisis: 0,
      bereavement,
      note: llm.reason,
    };
  return { status: 'approved', risk: 'none', crisis: 0, bereavement, note: '' };
}
