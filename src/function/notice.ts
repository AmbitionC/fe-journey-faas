import {
  Provide,
  ServerlessTrigger,
  ServerlessTriggerType,
  Inject,
  Body,
  Query,
  ALL,
} from '@midwayjs/core';
import { Context } from '@midwayjs/faas';
import { RedisService } from '@midwayjs/redis';
import { NoticeService } from '../service/notice';
import { NOTICE_CATEGORIES, NoticeCategory } from '../service/notice/render';
import { resolveUserInfo } from '../common/admin.guard';
import { R } from '../common/base.error.utils';

/** 全站消息中心（顶栏铃铛）：只看自己的，一律要登录。 */
@Provide()
export class NoticeHTTPService {
  @Inject()
  ctx: Context;

  @Inject()
  redisService: RedisService;

  @Inject()
  noticeService: NoticeService;

  private async mustUser(): Promise<string> {
    const info = await resolveUserInfo(this.ctx, this.redisService);
    if (!info?.userId) throw R.unauthorizedError('请先登录');
    return String(info.userId);
  }

  private category(v: unknown): NoticeCategory | 'all' {
    return (NOTICE_CATEGORIES as string[]).includes(String(v))
      ? (v as NoticeCategory)
      : 'all';
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '消息中心：各分类未读数（页头铃铛）',
    functionName: 'noticeUnread',
    name: 'noticeUnread',
    path: '/notice/unread',
    method: 'get',
  })
  async unread() {
    const userId = await this.mustUser();
    return { success: true, data: await this.noticeService.unread(userId) };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '消息中心：消息列表',
    functionName: 'noticeList',
    name: 'noticeList',
    path: '/notice/list',
    method: 'get',
  })
  async list(@Query(ALL) q: any) {
    const userId = await this.mustUser();
    const data = await this.noticeService.list(userId, {
      category: this.category(q?.category),
      offset: Number(q?.offset) || 0,
      limit: Number(q?.limit) || 20,
    });
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '消息中心：标为已读（按条 / 按分类 / 按跳转地址 / 全部）',
    functionName: 'noticeRead',
    name: 'noticeRead',
    path: '/notice/read',
    method: 'post',
  })
  async read(@Body(ALL) body: any) {
    const userId = await this.mustUser();
    const ids = Array.isArray(body?.ids)
      ? body.ids.map(Number).filter((n: number) => n > 0)
      : [];
    const link = typeof body?.link === 'string' ? body.link.slice(0, 255) : '';
    // 「全部已读」必须显式说 all，免得空 ids 被当成全部
    if (!ids.length && !link && !body?.category && body?.all !== true)
      throw R.error('没有指定要标已读的消息');
    await this.noticeService.markRead(userId, {
      ids,
      link,
      category: this.category(body?.category),
    });
    return { success: true, data: await this.noticeService.unread(userId) };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '消息中心：通知设置',
    functionName: 'noticeSettings',
    name: 'noticeSettings',
    path: '/notice/settings',
    method: 'get',
  })
  async settings() {
    const userId = await this.mustUser();
    return { success: true, data: await this.noticeService.settings(userId) };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '消息中心：保存通知设置',
    functionName: 'noticeSaveSettings',
    name: 'noticeSaveSettings',
    path: '/notice/settings',
    method: 'post',
  })
  async saveSettings(@Body(ALL) body: any) {
    const userId = await this.mustUser();
    return {
      success: true,
      data: await this.noticeService.saveSettings(userId, body?.muted),
    };
  }
}
