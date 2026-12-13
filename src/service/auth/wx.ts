import { Inject, Provide, ILogger } from '@midwayjs/core';
import { InjectEntityModel } from '@midwayjs/typeorm';
import { RedisService } from '@midwayjs/redis';
import { Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import { UserEntity } from '../../entity/user';
import { UserDTO } from '../../dto/user';
import { R } from '../../common/base.error.utils';
import { beijingDay } from '../../common/signupSite';
import { randomNickName } from '../../common/nickname';
import { hasValidMemberColumn } from '../../common/membership';
import {
  WxSession,
  code2SessionUrl,
  isLightUserId,
  mergedExpiry,
  newLightUserId,
  parseSession,
} from '../../common/wxAccount';
import { AuthService } from './index';
import { SmsAuthService } from './sms';
import { UserService } from '../user';
import { EntitlementService } from '../entitlement';

/**
 * 微信小程序登录与绑定手机号（账号模型见 common/wxAccount）。
 *
 * 环境变量：WX_MP_APPID / WX_MP_SECRET（公众平台「开发管理 → 开发设置」）。缺任一 ⟹ 功能视为未开通，
 * 登录接口直接报「暂未开通」，小程序按游客处理。
 *
 * 表 wx_account（CREATE TABLE IF NOT EXISTS 自建，主库 synchronize=false）：
 * - openid 唯一；user_id 是这个微信现在登录到的账号（没绑手机号时等于 light_id，绑定后是手机号）；
 * - light_id 永远留着，绑定后用来追溯并过去的数据。
 */

/** 同一个轻账号每天最多发几条绑定验证码（每条短信都花钱；短信服务自己还有同号、同 IP、全站上限）。 */
export const WX_BIND_SEND_DAILY = 5;

/** 绑定时并过去的表：[说明, SQL]。UPDATE IGNORE 遇到手机号账号已有同一条（同一篇收藏、同一道题）就跳过，保留手机号账号那条。 */
const MERGE_STEPS: Array<[string, string]> = [
  [
    '收藏和点赞',
    'UPDATE IGNORE user_article_action SET userId = ? WHERE userId = ?',
  ],
  ['做题记录', 'UPDATE IGNORE qbank_attempt SET user_id = ? WHERE user_id = ?'],
  ['主观题作答', 'UPDATE IGNORE qbank_open SET user_id = ? WHERE user_id = ?'],
  ['做题流水', 'UPDATE qbank_log SET user_id = ? WHERE user_id = ?'],
];

const affected = (res: any): number =>
  Number(res?.affectedRows ?? res?.[0]?.affectedRows ?? 0) || 0;

@Provide()
export class WxAuthService {
  @InjectEntityModel(UserEntity)
  userModel: Repository<UserEntity>;

  @Inject()
  redisService: RedisService;

  @Inject()
  authService: AuthService;

  @Inject()
  userService: UserService;

  @Inject()
  smsAuthService: SmsAuthService;

  @Inject()
  entitlementService: EntitlementService;

  @Inject()
  logger: ILogger;

  /** 测试注入：替换真实 HTTP 调用。 */
  fetchImpl?: (url: string, init?: any) => Promise<any>;

  private schemaReady: Promise<void> | null = null;

  config(): { appid: string; secret: string } | null {
    const appid = (process.env.WX_MP_APPID || '').trim();
    const secret = (process.env.WX_MP_SECRET || '').trim();
    return appid && secret ? { appid, secret } : null;
  }

  enabled(): boolean {
    return !!this.config();
  }

  private q(sql: string, params: any[] = []): Promise<any> {
    return this.userModel.manager.query(sql, params);
  }

  ensureSchema(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = this.q(
        `CREATE TABLE IF NOT EXISTS wx_account (
          id BIGINT AUTO_INCREMENT PRIMARY KEY,
          openid VARCHAR(64) NOT NULL,
          unionid VARCHAR(64) NOT NULL DEFAULT '',
          user_id VARCHAR(20) NOT NULL,
          light_id VARCHAR(20) NOT NULL,
          bound_at DATETIME NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE KEY uk_wx_openid (openid),
          UNIQUE KEY uk_wx_light (light_id),
          KEY idx_wx_user (user_id)
        ) DEFAULT CHARSET=utf8mb4`
      )
        .then(() => undefined)
        .catch((e: any) => {
          // 建表失败不缓存，下次请求再试
          this.schemaReady = null;
          throw e;
        });
    }
    return this.schemaReady;
  }

  /** 用 wx.login 的 code 向微信换 openid。 */
  async code2Session(code: string): Promise<WxSession> {
    const cfg = this.config();
    if (!cfg) throw R.error('小程序登录暂未开通');
    const c = String(code || '').trim();
    if (!c || c.length > 128) throw R.error('微信登录凭证无效，请重试');
    let json: any;
    try {
      const f = this.fetchImpl || (globalThis as any).fetch;
      const res = await f(code2SessionUrl(cfg.appid, cfg.secret, c), {
        method: 'GET',
      });
      json = await res.json();
    } catch (e: any) {
      // 地址里带 secret，错误信息只记 message，不记 URL
      this.logger.warn('[wx] code2Session 请求失败：%s', e?.message);
      throw R.error('微信登录失败，请稍后再试');
    }
    try {
      return parseSession(json);
    } catch (e: any) {
      this.logger.warn(
        '[wx] code2Session 被拒 errcode=%s errmsg=%s',
        e?.code,
        e?.detail
      );
      throw R.error(e?.message || '微信登录失败，请稍后再试');
    }
  }

  private async findAccount(
    openid: string
  ): Promise<{ user_id: string; light_id: string } | null> {
    const rows = await this.q(
      'SELECT user_id, light_id FROM wx_account WHERE openid = ? LIMIT 1',
      [openid]
    );
    return rows?.[0] || null;
  }

  /** 轻账号在 user 表里的那一行；并发建号时后到的那次会撞「已注册」，再查一次即可。 */
  private async ensureLightUser(lightId: string): Promise<void> {
    const dto = Object.assign(new UserDTO(), {
      phoneNumber: lightId,
      nickName: randomNickName(),
      // 轻账号没有密码登录入口；给一个谁也不知道的随机值，满足列非空
      password: randomUUID(),
    });
    try {
      await this.userService.createUser(dto);
    } catch (e) {
      if (!(await this.authService.findByPhone(lightId))) throw e;
    }
  }

  /**
   * 小程序登录：code → openid → 这个微信对应的账号（没有就建轻账号）→ 签发 token。
   * 返回 phoneBound 让小程序知道要不要显示「绑定手机号」。
   */
  async login(code: string): Promise<{
    token: string;
    expire: number;
    isNew: boolean;
    phoneBound: boolean;
    userId: string;
  }> {
    const session = await this.code2Session(code);
    await this.ensureSchema();
    let account = await this.findAccount(session.openid);
    let isNew = false;
    if (!account) {
      const lightId = newLightUserId();
      // INSERT IGNORE + 回读：同一个微信并发两次首次登录时，以先写进去的那行为准
      await this.q(
        'INSERT IGNORE INTO wx_account (openid, unionid, user_id, light_id) VALUES (?, ?, ?, ?)',
        [session.openid, session.unionid, lightId, lightId]
      );
      account = await this.findAccount(session.openid);
      if (!account) throw R.error('微信登录失败，请稍后再试');
      isNew = account.light_id === lightId;
    }
    const userId = String(account.user_id);
    let user = await this.authService.findByPhone(userId);
    if (!user) {
      // 手机号账号不存在（理论上不会发生：绑定时已确保存在）不在这里悄悄重建
      if (!isLightUserId(userId)) throw R.error('账号状态异常，请联系客服');
      await this.ensureLightUser(userId);
      user = { id: '', role: 'user' };
    }
    const t = await this.authService.issueToken(userId, user.role);
    return { ...t, isNew, phoneBound: !isLightUserId(userId), userId };
  }

  /** 当前登录的必须是还没绑定的轻账号，且确实是微信登录建出来的。 */
  private async assertLight(userId: string): Promise<void> {
    if (!userId) throw R.unauthorizedError('请先在小程序里登录');
    if (!isLightUserId(userId)) throw R.error('已经绑定过手机号了');
    await this.ensureSchema();
    const rows = await this.q(
      'SELECT 1 AS ok FROM wx_account WHERE light_id = ? AND user_id = ? LIMIT 1',
      [userId, userId]
    );
    if (!rows?.[0]) throw R.error('已经绑定过手机号了');
  }

  private async assertPhoneFree(phone: string): Promise<void> {
    const rows = await this.q(
      'SELECT 1 AS ok FROM wx_account WHERE user_id = ? LIMIT 1',
      [phone]
    );
    if (rows?.[0]) throw R.error('这个手机号已经绑定了另一个微信');
  }

  /**
   * 给要绑定的手机号发验证码。网页版发码前要过图片验证码；这里换成「必须是已登录的微信轻账号」
   * 加每个轻账号每天 WX_BIND_SEND_DAILY 条——刷这个接口需要真实微信号，而且一个号一天最多 5 条。
   * 计数失败时拒发（和短信服务一样失败关闭）。
   */
  async sendBindCode(userId: string, phone: string, ip: string): Promise<void> {
    if (!this.smsAuthService.enabled()) throw R.error('短信验证暂未开通');
    await this.assertLight(userId);
    await this.assertPhoneFree(phone);
    let over = false;
    try {
      const key = `wx:bind:send:${beijingDay()}:${userId}`;
      const n = await this.redisService.incr(key);
      if (n === 1) await this.redisService.expire(key, 86400);
      over = n > WX_BIND_SEND_DAILY;
    } catch (e: any) {
      this.logger.warn('[wx] 绑定发码计数失败，拒绝发送：%s', e?.message);
      throw R.error('短信服务暂不可用，请稍后再试');
    }
    if (over) throw R.error('今天获取验证码的次数已达上限，请明天再试');
    await this.smsAuthService.send(phone, 'bind', ip);
  }

  /** 轻账号当前会员到期日：权益记录 / Skill 会员 / 存量会员列，取最晚的；都没有则 null。 */
  private async lightExpiry(lightId: string): Promise<Date | null> {
    let latest: Date | null = await this.entitlementService
      .currentExpiry(lightId)
      .catch(() => null);
    const rows = await this.q(
      'SELECT isMember, memberDate FROM `user` WHERE phoneNumber = ? LIMIT 1',
      [lightId]
    ).catch(() => []);
    const u = rows?.[0];
    if (u && hasValidMemberColumn(!!Number(u.isMember), u.memberDate)) {
      const d = new Date(`${String(u.memberDate).trim().replace(' ', 'T')}Z`);
      if (Number.isFinite(d.getTime()) && (!latest || d > latest)) latest = d;
    }
    return latest;
  }

  /**
   * 把轻账号的数据并到手机号账号。每一步各自兜错：某张表并失败只记日志，不让整个绑定失败
   * （映射已经改了，数据还留在 light_id 名下，可以事后按日志补并）。
   * 会员：先给手机号账号顺延，再把轻账号的权益记录置为到期，避免同一份时长两边都能用。
   */
  async mergeInto(
    lightId: string,
    phone: string
  ): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const [label, sql] of MERGE_STEPS) {
      try {
        out[label] = affected(await this.q(sql, [phone, lightId]));
      } catch (e: any) {
        this.logger.warn(
          '[wx] 合并「%s」失败 %s → %s：%s',
          label,
          lightId,
          phone,
          e?.message
        );
      }
    }
    try {
      const now = new Date();
      const [target, light] = await Promise.all([
        this.entitlementService.currentExpiry(phone).catch(() => null),
        this.lightExpiry(lightId),
      ]);
      const expireAt = mergedExpiry(now, target, light);
      if (expireAt) {
        await this.q(
          'INSERT INTO member_entitlement (userId, source, startAt, expireAt, meta) VALUES (?, ?, ?, ?, ?)',
          [
            phone,
            'wx_merge',
            now,
            expireAt,
            JSON.stringify({
              from: lightId,
              days: Math.ceil((light!.getTime() - now.getTime()) / 86400000),
            }),
          ]
        );
        await this.q(
          'UPDATE member_entitlement SET expireAt = ? WHERE userId = ? AND expireAt > ?',
          [now, lightId, now]
        );
        await this.q(
          "UPDATE `user` SET isMember = 0, memberDate = '1970-01-01 00:00:00' WHERE phoneNumber = ?",
          [lightId]
        );
        out['会员天数'] = Math.ceil(
          (light!.getTime() - now.getTime()) / 86400000
        );
      }
    } catch (e: any) {
      this.logger.warn(
        '[wx] 合并会员时长失败 %s → %s：%s',
        lightId,
        phone,
        e?.message
      );
    }
    return out;
  }

  /**
   * 绑定手机号：核验证码 → 手机号没注册过就用它建号 → 映射改指向手机号 → 并数据 → 换发手机号账号的 token。
   * 映射用带条件的 UPDATE 改，同一个轻账号并发两次绑定只有一次成功。
   */
  async bindPhone(
    userId: string,
    phone: string,
    code: string,
    oldToken?: string
  ): Promise<{
    token: string;
    expire: number;
    phoneBound: true;
    isNew: boolean;
    merged: Record<string, number>;
  }> {
    await this.assertLight(userId);
    await this.assertPhoneFree(phone);
    if (
      !(await this.smsAuthService.verify(phone, String(code || ''), 'bind'))
    ) {
      throw R.error('短信验证码错误或已过期');
    }
    let target = await this.authService.findByPhone(phone);
    let isNew = false;
    if (!target) {
      // 这个手机号还没注册过：沿用小程序里已经在用的昵称建号，之后想用密码登录走网页版「忘记密码」
      const rows = await this.q(
        'SELECT nickName FROM `user` WHERE phoneNumber = ? LIMIT 1',
        [userId]
      ).catch(() => []);
      const dto = Object.assign(new UserDTO(), {
        phoneNumber: phone,
        nickName: rows?.[0]?.nickName || randomNickName(),
        password: randomUUID(),
      });
      await this.userService.createUser(dto);
      target = { id: '', role: 'user' };
      isNew = true;
    }
    const moved = affected(
      await this.q(
        'UPDATE wx_account SET user_id = ?, bound_at = NOW() WHERE light_id = ? AND user_id = ?',
        [phone, userId, userId]
      )
    );
    if (!moved) throw R.error('绑定没有成功，请重试');
    const merged = await this.mergeInto(userId, phone);
    const t = await this.authService.issueToken(phone, target.role);
    if (oldToken) {
      await Promise.resolve(
        this.redisService.del(`token:${oldToken}`, `token:${oldToken}:iat`)
      ).catch(() => {});
    }
    return { ...t, phoneBound: true, isNew, merged };
  }
}
