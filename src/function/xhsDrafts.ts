import {
  ALL,
  Body,
  Inject,
  Provide,
  Query,
  ServerlessTrigger,
  ServerlessTriggerType,
} from '@midwayjs/core';
import { Context } from '@midwayjs/faas';
import { RedisService } from '@midwayjs/redis';
import { assertAdmin, resolveUserInfo } from '../common/admin.guard';
import { DraftError } from '../service/xhsDrafts/model';
import { XhsDraftService } from '../service/xhsDrafts';

@Provide()
export class XhsDraftHTTPService {
  @Inject() ctx: Context;
  @Inject() redisService: RedisService;
  @Inject() drafts: XhsDraftService;

  private async admin(
    operation: string,
    run: (actor: string) => Promise<unknown>
  ) {
    this.ctx.set('Cache-Control', 'private, no-store');
    this.ctx.set('X-Content-Type-Options', 'nosniff');
    this.ctx.set('Referrer-Policy', 'no-referrer');
    const info = await resolveUserInfo(this.ctx, this.redisService);
    if (!info?.userId || String(info.userId).startsWith('guest:')) {
      this.ctx.status = 401;
      return { success: false, message: '请先登录管理后台' };
    }
    try {
      await assertAdmin({ userInfo: info }, this.redisService);
    } catch {
      this.ctx.status = 403;
      return { success: false, message: '仅管理员可访问草稿库' };
    }
    try {
      const data = await run(String(info.userId));
      return Buffer.isBuffer(data) ? data : { success: true, data };
    } catch (err) {
      const status = err instanceof DraftError ? err.status : 503;
      if (status >= 500) console.error('[xhs-drafts]', operation, status);
      this.ctx.status = status;
      // Never propagate raw OSS/SQL errors, keys, token, draft content or image bytes.
      return {
        success: false,
        message:
          err instanceof DraftError
            ? err.message
            : '草稿服务暂不可用，请稍后重试',
      };
    }
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    functionName: 'xhsDraftList',
    path: '/xhs-drafts/list',
    method: 'get',
  })
  async list(@Query(ALL) query: any) {
    return this.admin('list', () => this.drafts.list(query));
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    functionName: 'xhsDraftDetail',
    path: '/xhs-drafts/detail',
    method: 'get',
  })
  async detail(@Query(ALL) query: any) {
    return this.admin('detail', () => this.drafts.detail(query));
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    functionName: 'xhsDraftSources',
    path: '/xhs-drafts/sources',
    method: 'get',
  })
  async sources(@Query(ALL) query: any) {
    return this.admin('sources', () => this.drafts.sources(query));
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    functionName: 'xhsDraftCommand',
    path: '/xhs-drafts/command',
    method: 'post',
  })
  async command(@Body(ALL) body: any) {
    return this.admin('command', actor => this.drafts.command(body, actor));
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    functionName: 'xhsDraftUpload',
    path: '/xhs-drafts/upload',
    method: 'post',
  })
  async upload(@Body(ALL) body: any) {
    return this.admin('upload', actor => this.drafts.upload(body, actor));
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    functionName: 'xhsDraftImage',
    path: '/xhs-drafts/image',
    method: 'get',
  })
  async image(@Query(ALL) query: any) {
    return this.admin('image', async () => {
      const { format, bytes } = await this.drafts.image(query);
      this.ctx.set('Content-Type', `image/${format}`);
      return bytes;
    });
  }
}
