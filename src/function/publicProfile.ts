import {
  Provide,
  ServerlessTrigger,
  ServerlessTriggerType,
  Inject,
  Query,
  Body,
  ALL,
} from '@midwayjs/core';
import { Context } from '@midwayjs/faas';
import { RedisService } from '@midwayjs/redis';
import { NoAuth } from '../decorator/noAuth';
import { R } from '../common/base.error.utils';
import { PublicProfileService } from '../service/publicProfile';

/** 公开个人主页（/u/:slug）。看别人不用登录；开关只能本人改。 */
@Provide()
export class PublicProfileHTTPService {
  @Inject()
  ctx: Context;

  @Inject()
  redisService: RedisService;

  @Inject()
  publicProfileService: PublicProfileService;

  /** 只认 token（中间件挂的 ctx.userInfo，或直接拿请求头 token 反查），绝不信任入参里的 userId */
  private async viewerId(): Promise<string | null> {
    const fromCtx = (this.ctx as any).userInfo?.userId;
    if (fromCtx) return String(fromCtx);
    try {
      const h: any =
        (this.ctx as any).header || (this.ctx as any).headers || {};
      const token =
        (h.token as string) ||
        (h.authorization as string)?.replace('Bearer ', '');
      if (!token) return null;
      const s = await this.redisService.get(`token:${token}`);
      const uid = s ? JSON.parse(s)?.userId : null;
      return uid ? String(uid) : null;
    } catch {
      return null;
    }
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '公开个人主页（学习热力图 / 统计 / 最近动态）',
    functionName: 'publicProfileGet',
    name: 'publicProfileGet',
    path: '/profile/public',
    method: 'get',
  })
  @NoAuth()
  async getProfile(@Query('slug') slug: string) {
    const data = await this.publicProfileService.getProfile(
      slug,
      await this.viewerId()
    );
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '本人：个人主页设置（是否公开 + 主页地址）',
    functionName: 'publicProfileSettings',
    name: 'publicProfileSettings',
    path: '/profile/public/settings',
    method: 'get',
  })
  async mySettings() {
    const uid = await this.viewerId();
    if (!uid) throw R.unauthorizedError('请先登录');
    return {
      success: true,
      data: await this.publicProfileService.mySettings(uid),
    };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '本人：公开 / 隐藏个人主页',
    functionName: 'publicProfileVisibility',
    name: 'publicProfileVisibility',
    path: '/profile/public/visibility',
    method: 'post',
  })
  async setVisibility(@Body(ALL) body: { visible?: boolean }) {
    const uid = await this.viewerId();
    if (!uid) throw R.unauthorizedError('请先登录');
    if (typeof body?.visible !== 'boolean') throw R.error('参数错误');
    return {
      success: true,
      data: await this.publicProfileService.setVisibility(uid, body.visible),
    };
  }
}
