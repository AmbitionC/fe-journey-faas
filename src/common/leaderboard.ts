import { displayNickName } from './nickname';

/**
 * 排行榜公共小工具（学习榜 / 刷题榜共用）。
 *
 * 隐私：榜单对所有访客可见，只回昵称 / 头像 / 名次，不回手机号。
 * 但不少人注册时直接把手机号或长串数字填成了昵称，原样上榜等于把手机号公开，
 * 所以别人的昵称里 ≥7 位的连续数字一律打码（本人看自己那行不打码）。
 */
export function publicNickName(
  nick: string | null | undefined,
  user?: { id?: string | number } | null
): string {
  // 老的「用户_HHMMSS」按 id 换成词库名（与本人下次登录迁移成的名字一致，见 common/nickname）
  const name = displayNickName({ id: user?.id, nickName: nick });
  if (!name) return '匿名用户';
  return name.replace(/\d{7,}/g, run => {
    const keepHead = 3;
    const keepTail = 2;
    return (
      run.slice(0, keepHead) +
      '*'.repeat(run.length - keepHead - keepTail) +
      run.slice(-keepTail)
    );
  });
}

/** 北京时间本月 1 日零点（作为 Date，给 createTime 这类时间列做下界） */
export function beijingMonthStart(now: Date = new Date()): Date {
  const bj = new Date(now.getTime() + 8 * 3600 * 1000);
  const y = bj.getUTCFullYear();
  const m = bj.getUTCMonth();
  return new Date(Date.UTC(y, m, 1) - 8 * 3600 * 1000);
}

/**
 * 测试 / 巡检账号不参与任何公开排行榜（2026-11-30 owner：算法榜第一名是「巡检测试」）。
 *
 * 三种标记，任一命中即排除（只影响榜单展示，账号本身照常可用）：
 * 1. 账号 role = 'test'：以后新建测试账号直接把 role 设成 test，最干净；
 * 2. 手机号在 GROWTH_INTERNAL_USER_IDS（增长复盘已在用的「内部/自测账号」名单）里；
 * 3. 昵称明显是测试号：巡检 / 拨测 / 自测 / 回归测试 / 测试账号 / 机器人 / test、qa、bot 之类。
 *    只认这些明确字样，「测试工程师小王」这种真实昵称不会被误伤。
 */
const TEST_NICK_RE =
  /巡检|拨测|自测|回归测试|冒烟|测试(账号|帐号|号|用户|专用)|机器人|^\s*(test|qa|bot|robot|probe|smoke)[\s_\-\d]*$/i;

export function isTestNickName(nick: string | null | undefined): boolean {
  return TEST_NICK_RE.test(String(nick || ''));
}

export function isRankingExcluded(
  user:
    | { phoneNumber?: string; nickName?: string | null; role?: string | null }
    | null
    | undefined,
  internalUserIds: string[] = []
): boolean {
  if (!user) return false;
  if (String(user.role || '').toLowerCase() === 'test') return true;
  if (user.phoneNumber && internalUserIds.includes(String(user.phoneNumber)))
    return true;
  return isTestNickName(user.nickName);
}
