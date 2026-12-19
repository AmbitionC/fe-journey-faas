import { createHash, randomInt } from 'crypto';

/**
 * 新用户默认昵称（2026-11-30 owner）：旧的「用户_HHMMSS」人一多就分不清、也看不出是谁，
 * 改成「形容词 + 名词」两段词库随机组合，贴合求职 / 学习 / Agent 主题。
 *
 * - 允许重名：用户靠 id 区分，昵称只求好认、好记。51 × 51 ≈ 2600 种组合。
 * - 词库只放积极、中性的词；任意两两组合都要读得通、不冒犯（test/nickname.test.ts 全量校验长度与敏感字）。
 * - 往词库加词随意，但**别删、别调顺序**：存量「用户_xxxxxx」老昵称是按种子
 *   确定性映射到词库下标的（nicknameFromSeed），调了顺序，榜上显示的名字会和用户登录后迁移成的名字对不上。
 */
export const NICK_ADJECTIVES = [
  '元气', '好奇', '勇敢', '机智', '淡定', '专注', '自律', '热血', '清醒', '乐观',
  '闪光', '稳健', '硬核', '通透', '坚定', '敏捷', '从容', '松弛', '认真', '勤奋',
  '靠谱', '温柔', '快乐', '无畏', '灵动', '果敢', '沉稳', '睿智', '开朗', '早起',
  '晨读', '追光', '向阳', '逐梦', '破浪', '乘风', '登峰', '星光', '晴天', '满分',
  '上岸', '开挂', '满级', '进阶', '满血', '宝藏', '低调', '安静', '闪电', '好运',
  '幸运',
] as const;

export const NICK_NOUNS = [
  '调参侠', '炼丹师', '提示词匠', 'Agent学徒', 'Agent玩家', '算法家', '模型猎手', '向量旅人', '数据猫', '代码诗人',
  'Offer猎人', '面霸', '简历达人', '实习生', '追梦人', '刷题王', '学习委员', '课代表', '读书人', '学霸',
  '探索者', '笔记侠', '工程师', '架构师', '程序猿', 'Debug侠', '全栈侠', '极客', '产品喵', '小火箭',
  '小行星', '小海豚', '小狐狸', '猫头鹰', '小飞侠', '旅行家', '观星者', '造梦师', '摘星人', '领航员',
  '航海家', '拾光者', '书虫', '小太阳', '小蜜蜂', '小松鼠', '小鲸鱼', '少年', '解题人', '上进生',
  '自习生',
] as const;

/** 词库组合总数（笛卡尔积） */
export const NICKNAME_SPACE = NICK_ADJECTIVES.length * NICK_NOUNS.length;

/** 随机生成一个昵称（新用户建号、「换一个」都用它） */
export function randomNickName(): string {
  return (
    NICK_ADJECTIVES[randomInt(NICK_ADJECTIVES.length)] +
    NICK_NOUNS[randomInt(NICK_NOUNS.length)]
  );
}

/** 按种子确定性生成（同一种子永远同一个名字）：存量老昵称迁移 / 展示时用 */
export function nicknameFromSeed(seed: string): string {
  const h = createHash('sha1').update(`nick:${seed}`).digest();
  return (
    NICK_ADJECTIVES[h.readUInt32BE(0) % NICK_ADJECTIVES.length] +
    NICK_NOUNS[h.readUInt32BE(4) % NICK_NOUNS.length]
  );
}

/** 旧版系统自动给的默认昵称「用户_HHMMSS」（前端注册留空、短信登录自动建号）——没改过名的人才长这样 */
export function isLegacyAutoNickName(nick: string | null | undefined): boolean {
  return /^用户_\d{6}$/.test(String(nick || '').trim());
}

/** 是不是词库组合出来的名字（统计「多少人沿用系统昵称」用） */
export function isGeneratedNickName(nick: string | null | undefined): boolean {
  const n = String(nick || '').trim();
  const adj = NICK_ADJECTIVES.find(a => n.startsWith(a));
  return !!adj && (NICK_NOUNS as readonly string[]).includes(n.slice(adj.length));
}

/** 沿用系统默认昵称（新旧两种形制都算） */
export function isSystemNickName(nick: string | null | undefined): boolean {
  return isLegacyAutoNickName(nick) || isGeneratedNickName(nick);
}

/** 存量老昵称迁移用的种子：和头像种子同源（u<自增 id>），不含手机号 */
export function legacyNickSeed(user: { id?: string | number } | null | undefined): string | null {
  return user?.id !== undefined && user?.id !== null ? `u${user.id}` : null;
}

/**
 * 对外展示用的昵称：老的「用户_xxxxxx」按 id 换成词库名（与用户下次登录时迁移成的名字一致），
 * 其余原样返回。
 */
export function displayNickName(
  user: { id?: string | number; nickName?: string | null } | null | undefined
): string {
  const nick = String(user?.nickName || '').trim();
  const seed = legacyNickSeed(user);
  if (isLegacyAutoNickName(nick) && seed) return nicknameFromSeed(seed);
  return nick;
}

/** 用户自己提交的昵称：去首尾空白、最多 20 个字符（与前端输入框上限一致） */
export const NICKNAME_MAX = 20;
export function normalizeNickName(nick: unknown): string {
  return Array.from(String(nick ?? '').trim()).slice(0, NICKNAME_MAX).join('');
}
