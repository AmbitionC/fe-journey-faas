/**
 * 微信小程序账号（2026-12-13，小程序版首期）。
 *
 * 全站的用户 ID 就是手机号（token 里的 userId、各业务表的 userId 都是它）。小程序里
 * 个人主体拿不到「一键获取手机号」，又不想一进来就逼人填手机号收短信，所以：
 *
 * - `wx.login` 的 code 换到 openid 后，先给一个**轻账号**：user 表里一行，phoneNumber 列
 *   存的是 `wx_` 开头的随机短 ID（不是手机号）。做题、收藏、阅读额度都按它记，现有接口不用改。
 * - 用户之后在小程序里绑定手机号（短信验证码）：把轻账号的数据并到手机号账号上，
 *   `wx_account` 表里的映射改指向手机号，此后这个微信登录拿到的就是手机号账号——
 *   和网页版是同一个账号。
 *
 * 轻账号 ID 为什么不直接用 openid：`user_article_action.userId` 只有 20 个字符，
 * `wx_` + openid（28 位）放不下；而且 openid 不该出现在各业务表和日志里。
 */
import { randomBytes } from 'crypto';

export const LIGHT_PREFIX = 'wx_';

/** 是不是还没绑手机号的小程序轻账号。 */
export function isLightUserId(userId?: string | null): boolean {
  return typeof userId === 'string' && userId.startsWith(LIGHT_PREFIX);
}

/** 新的轻账号 ID：`wx_` + 13 位随机字符，共 16 位（各表 userId 最短的是 20 位）。 */
export function newLightUserId(
  rand: (n: number) => Buffer = randomBytes
): string {
  const n = BigInt('0x' + rand(9).toString('hex'));
  return LIGHT_PREFIX + n.toString(36).padStart(14, '0').slice(-13);
}

export interface WxSession {
  openid: string;
  unionid: string;
}

/** 给用户看的话；errcode 原值进日志。常见码见微信文档 auth.code2Session。 */
export function wxErrorMessage(errcode?: number): string {
  // 40029 code 无效、40163 code 已被用过：让小程序重新 wx.login 再试一次即可
  if (errcode === 40029 || errcode === 40163)
    return '微信登录凭证已失效，请重试';
  if (errcode === 45011) return '登录太频繁，请稍后再试';
  return '微信登录失败，请稍后再试';
}

/** 解析 code2Session 的回包。失败抛 Error（message 是给用户看的话，code 属性是微信原始码）。 */
export function parseSession(json: any): WxSession {
  const errcode = Number(json?.errcode || 0);
  const openid = String(json?.openid || '');
  if (errcode || !openid) {
    const err: any = new Error(wxErrorMessage(errcode));
    err.code = errcode || -1;
    err.detail = String(json?.errmsg || '');
    throw err;
  }
  // session_key 只用于解密微信加密数据，这里用不到，不落库也不往外传
  return { openid, unionid: String(json?.unionid || '') };
}

export function code2SessionUrl(
  appid: string,
  secret: string,
  code: string
): string {
  const q = new URLSearchParams({
    appid,
    secret,
    js_code: code,
    grant_type: 'authorization_code',
  });
  return `https://api.weixin.qq.com/sns/jscode2session?${q.toString()}`;
}

/**
 * 绑定手机号时把轻账号剩下的会员时长并过去：接在手机号账号当前到期日之后
 * （2026-12-09 owner 定的口径：有效期内的接在到期日后）。轻账号没有剩余时长返回 null。
 */
export function mergedExpiry(
  now: Date,
  targetExpiry: Date | null,
  lightExpiry: Date | null
): Date | null {
  if (!lightExpiry) return null;
  const left = lightExpiry.getTime() - now.getTime();
  if (!(left > 0)) return null;
  const base =
    targetExpiry && targetExpiry.getTime() > now.getTime() ? targetExpiry : now;
  return new Date(base.getTime() + left);
}
