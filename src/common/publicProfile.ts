/**
 * 公开个人主页（/u/:slug，类 GitHub profile）的纯函数部分：热力图、连续天数、模块名。
 *
 * 隐私约定（2026-11-30）：
 * - 主页地址用 user.inviteCode 作 slug（与作品档案同一个），不用自增 id——自增 id 能被
 *   顺着 1、2、3… 扫出全站用户；inviteCode 是注册时随机的 8 位。
 * - 只回昵称（长数字打码）/ 头像 / 加入月份 / 学习统计，绝不回手机号、会员状态、订单。
 * - 用户可在「设置」里关掉公开（user.profilePublic=false），关掉后别人只看到「未公开」。
 * - 测试 / 巡检账号（isRankingExcluded）的主页对外一律当不存在。
 */

export const PROFILE_MODULE_LABEL: Record<string, string> = {
  knowledge: '知识点',
  interview: '面经',
  algorithm: '算法题解',
  project: '项目实战',
  soe: '央国企备考',
  civil: '考公备考',
};

/** 北京时间的 YYYY-MM-DD */
export function bjDay(d: Date | string | number): string {
  const t = new Date(d).getTime();
  return new Date(t + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function addDays(day: string, n: number): string {
  const t = Date.parse(`${day}T00:00:00Z`) + n * 86400 * 1000;
  return new Date(t).toISOString().slice(0, 10);
}

/**
 * 把「日期 → 次数」补齐成连续的 days 天（含今天，北京时间），老的在前。
 * 前端按周排成 GitHub 那样的格子。
 */
export function buildHeatmap(
  counts: Record<string, number>,
  days = 365,
  now: Date = new Date()
): Array<{ date: string; count: number }> {
  const today = bjDay(now);
  const out: Array<{ date: string; count: number }> = [];
  for (let i = days - 1; i >= 0; i--) {
    const date = addDays(today, -i);
    out.push({ date, count: Math.max(0, Number(counts[date] || 0)) });
  }
  return out;
}

/** 有学习记录的天数 / 最长连续 / 当前连续（今天还没学时，从昨天往回数也算连续） */
export function streakStats(heatmap: Array<{ date: string; count: number }>): {
  activeDays: number;
  longestStreak: number;
  currentStreak: number;
} {
  let activeDays = 0;
  let longest = 0;
  let run = 0;
  for (const d of heatmap) {
    if (d.count > 0) {
      activeDays++;
      run++;
      if (run > longest) longest = run;
    } else {
      run = 0;
    }
  }
  let current = 0;
  let i = heatmap.length - 1;
  if (i >= 0 && heatmap[i].count === 0) i--; // 今天还没学不算断
  for (; i >= 0 && heatmap[i].count > 0; i--) current++;
  return { activeDays, longestStreak: longest, currentStreak: current };
}

/** 多个来源的「日期 → 次数」相加 */
export function mergeDayCounts(
  ...maps: Array<Record<string, number>>
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of maps)
    for (const [k, v] of Object.entries(m || {}))
      out[k] = (out[k] || 0) + Number(v || 0);
  return out;
}

/** 主页 slug 只认邀请码格式，别的一律当不存在（顺带挡住拼 SQL 的怪输入） */
export function sanitizeProfileSlug(slug: unknown): string {
  const s = String(slug ?? '').trim();
  return /^[A-Za-z0-9_-]{4,32}$/.test(s) ? s : '';
}

/** 加入时间只给到月（「2026 年 8 月加入」），不给具体日期 */
export function joinedMonth(createTime: Date | string | undefined): string {
  if (!createTime) return '';
  return bjDay(createTime).slice(0, 7);
}
