/**
 * 消息中心（铃铛）的分类和文案：纯函数，单测直接测。
 *
 * 分类按「谁在跟我说话」分，不按板块分：回复 / 赞和摸摸头 / 系统。
 * 每条消息另有来源标签（知识库、校招树洞、徽章……），告诉用户它来自哪里。
 */

export type NoticeCategory = 'reply' | 'like' | 'system';
export const NOTICE_CATEGORIES: NoticeCategory[] = ['reply', 'like', 'system'];

export type NoticeSource =
  | 'annotation'
  | 'treehole'
  | 'badge'
  | 'member'
  | 'referral'
  | 'site';

/** 可以在「通知设置」里关掉的类别；关掉后照样记录，只是不亮红点 */
export type MuteKey = 'like' | 'treehole' | 'system';
export const MUTE_KEYS: MuteKey[] = ['like', 'treehole', 'system'];

export interface KindDef {
  category: NoticeCategory;
  source: NoticeSource;
  /** 同一个合并键、还没读的，再来一次就合并成一条（计数 +1），不新增 */
  merge: boolean;
}

export const KINDS: Record<string, KindDef> = {
  // 校招树洞（沿用树洞原有的文案和合并方式，消息里永远不出现回应人的身份）
  th_comment: { category: 'reply', source: 'treehole', merge: true },
  th_followup: { category: 'reply', source: 'treehole', merge: true },
  th_phrase: { category: 'like', source: 'treehole', merge: true },
  th_react: { category: 'like', source: 'treehole', merge: true },
  th_comforted: { category: 'like', source: 'treehole', merge: true },
  th_approved: { category: 'system', source: 'treehole', merge: false },
  th_held: { category: 'system', source: 'treehole', merge: false },
  // 文章划线与想法
  idea_reply: { category: 'reply', source: 'annotation', merge: false },
  reply_reply: { category: 'reply', source: 'annotation', merge: false },
  idea_like: { category: 'like', source: 'annotation', merge: true },
  reply_like: { category: 'like', source: 'annotation', merge: true },
  line_also: { category: 'like', source: 'annotation', merge: true },
  // 其他
  badge: { category: 'system', source: 'badge', merge: true },
  member_expire: { category: 'system', source: 'member', merge: false },
  // 微信扫码自报付款：核对未到账收回 / 复核后恢复（2026-12-01，mcp/billing 写入）
  order_revoked: { category: 'system', source: 'member', merge: false },
  order_restored: { category: 'system', source: 'member', merge: false },
  referral_reward: { category: 'system', source: 'referral', merge: false },
  // 管理员群发的全站公告（mcp/announce.ts）；会员版带补偿说明，图标用会员的
  announce: { category: 'system', source: 'site', merge: false },
  announce_member: { category: 'system', source: 'member', merge: false },
};

export const SOURCE_LABEL: Record<NoticeSource, string> = {
  annotation: '知识库',
  treehole: '校招树洞',
  badge: '徽章',
  member: '会员',
  referral: '邀请',
  site: '公告',
};

/** 树洞原来的 kind → 消息中心的 kind */
export const TREEHOLE_KIND: Record<string, string> = {
  comment: 'th_comment',
  followup: 'th_followup',
  phrase: 'th_phrase',
  react: 'th_react',
  comforted: 'th_comforted',
  approved: 'th_approved',
  held: 'th_held',
};

export interface NoticeRowLike {
  kind: string;
  cnt: number;
  actor_name: string;
  /** 单条时的原句（树洞已经拼好的文案、徽章名等） */
  text: string;
}

/**
 * 标题：一条时用原文案，合并后换成复数说法。
 * 「有人 / 有 N 个人」是树洞的匿名说法，知识库里的互动带昵称。
 */
export function renderTitle(r: NoticeRowLike): string {
  const n = Math.max(1, Number(r.cnt) || 1);
  const who = r.actor_name || '有人';
  const others = n > 1 ? `${who} 等 ${n} 人` : `${who} `;
  switch (r.kind) {
    case 'th_comment':
      return n > 1 ? `你的纸条收到了 ${n} 条评论` : r.text;
    case 'th_followup':
      return r.text;
    case 'th_phrase':
      return n > 1 ? `有 ${n} 个人给你留了话` : r.text;
    case 'th_react':
      return n > 1 ? `有 ${n} 个人回应了你的纸条` : r.text;
    case 'th_comforted':
      return r.text;
    case 'idea_reply':
      return `${who} 回复了你的想法`;
    case 'reply_reply':
      return `${who} 回复了你`;
    case 'idea_like':
      return `${others}赞了你的想法`;
    case 'reply_like':
      return `${others}赞了你的回复`;
    case 'line_also':
      return n > 1
        ? `又有 ${n} 人划了你划过的这句`
        : `${who} 也划了你划过的这句`;
    case 'badge':
      return n > 1 ? `你获得了 ${n} 枚新徽章` : `你获得了新徽章「${r.text}」`;
    default:
      return r.text;
  }
}

export function categoryOf(kind: string): NoticeCategory {
  return KINDS[kind]?.category || 'system';
}

/** 被静音的类别（不计红点）：按分类 + 来源两个维度判断 */
export function isMuted(kind: string, muted: MuteKey[]): boolean {
  const def = KINDS[kind];
  if (!def) return false;
  if (muted.includes('treehole') && def.source === 'treehole') return true;
  if (muted.includes('like') && def.category === 'like') return true;
  if (muted.includes('system') && def.category === 'system') return true;
  return false;
}

/** 静音条件翻成 SQL：返回要排除的 kind 列表 */
export function mutedKinds(muted: MuteKey[]): string[] {
  return Object.keys(KINDS).filter(k => isMuted(k, muted));
}

export function cleanMuted(input: unknown): MuteKey[] {
  if (!Array.isArray(input)) return [];
  return MUTE_KEYS.filter(k => input.includes(k));
}
