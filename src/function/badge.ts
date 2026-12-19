import {
  Provide,
  ServerlessTrigger,
  ServerlessTriggerType,
  Inject,
  Body,
  ALL,
} from '@midwayjs/core';
import { Context } from '@midwayjs/faas';
import { RedisService } from '@midwayjs/redis';
import { R } from '../common/base.error.utils';
import { BadgeService } from '../service/badge';

/** 徽章：全部只认 token 里的本人，不信任入参 userId */
@Provide()
export class BadgeHTTPService {
  @Inject()
  ctx: Context;

  @Inject()
  redisService: RedisService;

  @Inject()
  badgeService: BadgeService;

  private async uid(): Promise<string> {
    const fromCtx = (this.ctx as any).userInfo?.userId;
    if (fromCtx) return String(fromCtx);
    try {
      const h: any =
        (this.ctx as any).header || (this.ctx as any).headers || {};
      const token =
        (h.token as string) ||
        (h.authorization as string)?.replace('Bearer ', '');
      const s = token ? await this.redisService.get(`token:${token}`) : null;
      const uid = s ? JSON.parse(s)?.userId : null;
      if (uid) return String(uid);
    } catch {
      // fall through
    }
    throw R.unauthorizedError('请先登录');
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '徽章：判定并发放，返回还没看过的新徽章',
    functionName: 'badgeCheck',
    name: 'badgeCheck',
    path: '/badge/check',
    method: 'post',
  })
  async check() {
    return {
      success: true,
      data: await this.badgeService.check(await this.uid()),
    };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '徽章：本人的徽章墙（含进度）',
    functionName: 'badgeMine',
    name: 'badgeMine',
    path: '/badge/mine',
    method: 'get',
  })
  async mine() {
    return {
      success: true,
      data: await this.badgeService.mine(await this.uid()),
    };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '徽章：标记颁发动画已看过',
    functionName: 'badgeSeen',
    name: 'badgeSeen',
    path: '/badge/seen',
    method: 'post',
  })
  async seen(@Body(ALL) body: { ids?: string[] }) {
    return {
      success: true,
      data: await this.badgeService.markSeen(await this.uid(), body?.ids || []),
    };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '徽章：佩戴（最多 3 枚，按顺序）',
    functionName: 'badgeWear',
    name: 'badgeWear',
    path: '/badge/wear',
    method: 'post',
  })
  async wear(@Body(ALL) body: { ids?: string[] }) {
    return {
      success: true,
      data: await this.badgeService.wear(await this.uid(), body?.ids || []),
    };
  }
}
