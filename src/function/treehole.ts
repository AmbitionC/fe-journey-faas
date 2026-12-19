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
import { TreeholeService } from '../service/treehole';
import { MetricsService } from '../service/metrics';
import { resolveUserInfo, assertAdmin } from '../common/admin.guard';
import { R } from '../common/base.error.utils';
import { NoAuth } from '../decorator/noAuth';

/**
 * 校招树洞（/treehole/*）。
 *
 * 读：首页信息与信息流未登录可达（信息流只给第一屏预览），详情、我的树洞、通知要登录。
 * 写：一律要登录——账号是手机号注册的，登录即满足发帖前实名的要求。
 * 未登录统一抛 401，前端据此拉起登录框。
 */
@Provide()
export class TreeholeHTTPService {
  @Inject()
  ctx: Context;

  @Inject()
  redisService: RedisService;

  @Inject()
  treeholeService: TreeholeService;

  @Inject()
  metricsService: MetricsService;

  private async user(): Promise<{ userId?: string } | null> {
    return resolveUserInfo(this.ctx, this.redisService);
  }

  // 面向用户的接口只认「是谁」，不看角色：用户端没有管理员这回事
  private async mustUser(): Promise<{ userId: string }> {
    const info = await this.user();
    if (!info?.userId) throw R.unauthorizedError('登录后才能在树洞里写和回应');
    return { userId: String(info.userId) };
  }

  private track(
    userId: string | undefined,
    event: string,
    props?: Record<string, unknown>
  ) {
    this.metricsService.track({ userId, event, props }).catch(() => undefined);
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '树洞首页信息',
    functionName: 'treeholeHome',
    name: 'treeholeHome',
    path: '/treehole/home',
    method: 'get',
  })
  @NoAuth()
  async home() {
    const info = await this.user();
    const data = await this.treeholeService.home(
      info?.userId ? String(info.userId) : undefined
    );
    return { success: true, data };
  }

  /** 导航上的小圆点：只查未读数，全站页头都会调，保持最轻 */
  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '树洞未读数',
    functionName: 'treeholeUnread',
    name: 'treeholeUnread',
    path: '/treehole/unread',
    method: 'get',
  })
  @NoAuth()
  async unread() {
    const info = await this.user();
    if (!info?.userId) return { success: true, data: { unread: 0 } };
    const data = await this.treeholeService.unread(String(info.userId));
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '心情签到',
    functionName: 'treeholeCheckin',
    name: 'treeholeCheckin',
    path: '/treehole/checkin',
    method: 'post',
  })
  @NoAuth()
  async checkin(@Body(ALL) body: { mood?: string; text?: string }) {
    const { userId } = await this.mustUser();
    const data = await this.treeholeService.checkin(
      userId,
      body?.mood,
      body?.text
    );
    // 自己写的状态只报「是自己写的」，不报写了什么
    this.track(userId, 'treehole_checkin', { mood: data.mood });
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '树洞信息流',
    functionName: 'treeholeFeed',
    name: 'treeholeFeed',
    path: '/treehole/feed',
    method: 'get',
  })
  @NoAuth()
  async feed(
    @Query('tab') tab: string,
    @Query('mood') mood: string,
    @Query('moodText') moodText: string,
    @Query('offset') offset: string
  ) {
    const info = await this.user();
    const data = await this.treeholeService.feed({
      tab,
      mood,
      moodText,
      offset: Number(offset) || 0,
      userId: info?.userId ? String(info.userId) : undefined,
    });
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '纸条详情',
    functionName: 'treeholeNote',
    name: 'treeholeNote',
    path: '/treehole/note',
    method: 'get',
  })
  @NoAuth()
  async note(@Query('id') id: string) {
    const { userId } = await this.mustUser();
    const data = await this.treeholeService.detail(Number(id), userId);
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '写纸条',
    functionName: 'treeholeNoteCreate',
    name: 'treeholeNoteCreate',
    path: '/treehole/note/create',
    method: 'post',
  })
  @NoAuth()
  async noteCreate(@Body(ALL) body: any) {
    const { userId } = await this.mustUser();
    const data = await this.treeholeService.createNote(userId, body || {});
    this.track(userId, 'treehole_note', {
      mood: body?.mood,
      mode: body?.replyMode,
      visibility: data.visibility,
      held: data.held,
      length: String(body?.content || '').length,
    });
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: 'Iris 回信',
    functionName: 'treeholeNoteIris',
    name: 'treeholeNoteIris',
    path: '/treehole/note/iris',
    method: 'post',
  })
  @NoAuth()
  async noteIris(@Body(ALL) body: { noteId?: number }) {
    const { userId } = await this.mustUser();
    const data = await this.treeholeService.iris(userId, Number(body?.noteId));
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '和 Iris 接着聊',
    functionName: 'treeholeNoteTalk',
    name: 'treeholeNoteTalk',
    path: '/treehole/note/talk',
    method: 'post',
  })
  @NoAuth()
  async noteTalk(@Body(ALL) body: { noteId?: number; message?: string }) {
    const { userId } = await this.mustUser();
    const data = await this.treeholeService.talk(
      userId,
      Number(body?.noteId),
      body?.message
    );
    this.track(userId, 'treehole_talk', {
      noteId: body?.noteId,
      left: data.left,
    });
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '写后续',
    functionName: 'treeholeNoteFollowup',
    name: 'treeholeNoteFollowup',
    path: '/treehole/note/followup',
    method: 'post',
  })
  @NoAuth()
  async noteFollowup(@Body(ALL) body: any) {
    const { userId } = await this.mustUser();
    const data = await this.treeholeService.followup(userId, body || {});
    this.track(userId, 'treehole_followup', { noteId: body?.noteId });
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '写完之后的感受',
    functionName: 'treeholeNoteFeel',
    name: 'treeholeNoteFeel',
    path: '/treehole/note/feel',
    method: 'post',
  })
  @NoAuth()
  async noteFeel(@Body(ALL) body: { noteId?: number; feel?: string }) {
    const { userId } = await this.mustUser();
    const data = await this.treeholeService.feel(
      userId,
      Number(body?.noteId),
      body?.feel
    );
    this.track(userId, 'treehole_feel', { feel: body?.feel, kind: 'note' });
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '有被安慰到',
    functionName: 'treeholeNoteComforted',
    name: 'treeholeNoteComforted',
    path: '/treehole/note/comforted',
    method: 'post',
  })
  @NoAuth()
  async noteComforted(@Body(ALL) body: { noteId?: number }) {
    const { userId } = await this.mustUser();
    const data = await this.treeholeService.comforted(
      userId,
      Number(body?.noteId)
    );
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '删除自己的纸条',
    functionName: 'treeholeNoteDelete',
    name: 'treeholeNoteDelete',
    path: '/treehole/note/delete',
    method: 'post',
  })
  @NoAuth()
  async noteDelete(@Body(ALL) body: { noteId?: number }) {
    const { userId } = await this.mustUser();
    const data = await this.treeholeService.removeNote(
      userId,
      Number(body?.noteId)
    );
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '撕掉的纸条（只记心情、字数、感受）',
    functionName: 'treeholeVent',
    name: 'treeholeVent',
    path: '/treehole/vent',
    method: 'post',
  })
  @NoAuth()
  async vent(@Body(ALL) body: any) {
    const info = await this.user();
    const userId = info?.userId ? String(info.userId) : undefined;
    const data = await this.treeholeService.vent(userId, body || {});
    this.track(userId, 'treehole_vent', {
      mood: body?.mood,
      feel: body?.feel,
      length: Number(body?.length) || 0,
    });
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '快捷回应',
    functionName: 'treeholeReact',
    name: 'treeholeReact',
    path: '/treehole/react',
    method: 'post',
  })
  @NoAuth()
  async react(@Body(ALL) body: any) {
    const { userId } = await this.mustUser();
    const data = await this.treeholeService.react(userId, body || {});
    if (data.on)
      this.track(userId, 'treehole_react', {
        type: body?.type,
        phrase: !!body?.phrase,
      });
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '评论',
    functionName: 'treeholeCommentCreate',
    name: 'treeholeCommentCreate',
    path: '/treehole/comment/create',
    method: 'post',
  })
  @NoAuth()
  async commentCreate(@Body(ALL) body: any) {
    const { userId } = await this.mustUser();
    const data = await this.treeholeService.comment(userId, body || {});
    this.track(userId, 'treehole_comment', {
      noteId: body?.noteId,
      held: data.held,
    });
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '拿掉评论',
    functionName: 'treeholeCommentDelete',
    name: 'treeholeCommentDelete',
    path: '/treehole/comment/delete',
    method: 'post',
  })
  @NoAuth()
  async commentDelete(@Body(ALL) body: { commentId?: number }) {
    const { userId } = await this.mustUser();
    const data = await this.treeholeService.removeComment(
      userId,
      Number(body?.commentId)
    );
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '举报',
    functionName: 'treeholeReport',
    name: 'treeholeReport',
    path: '/treehole/report',
    method: 'post',
  })
  @NoAuth()
  async report(@Body(ALL) body: any) {
    const { userId } = await this.mustUser();
    const data = await this.treeholeService.report(userId, body || {});
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '我的树洞',
    functionName: 'treeholeMine',
    name: 'treeholeMine',
    path: '/treehole/mine',
    method: 'get',
  })
  @NoAuth()
  async mine() {
    const { userId } = await this.mustUser();
    const data = await this.treeholeService.mine(userId);
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '树洞通知',
    functionName: 'treeholeNotices',
    name: 'treeholeNotices',
    path: '/treehole/notices',
    method: 'get',
  })
  @NoAuth()
  async notices() {
    const { userId } = await this.mustUser();
    const data = await this.treeholeService.notices(userId);
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '通知标为已读',
    functionName: 'treeholeNoticesRead',
    name: 'treeholeNoticesRead',
    path: '/treehole/notices/read',
    method: 'post',
  })
  @NoAuth()
  async noticesRead() {
    const { userId } = await this.mustUser();
    const data = await this.treeholeService.readNotices(userId);
    return { success: true, data };
  }

  // ---- 以下接口只给管理后台（front-end-journey-manager 的「校招树洞」页）用，用户端不调 ----

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '审核队列与健康指标',
    functionName: 'treeholeAdminQueue',
    name: 'treeholeAdminQueue',
    path: '/treehole/admin/queue',
    method: 'get',
  })
  @NoAuth()
  async adminQueue() {
    await assertAdmin(this.ctx, this.redisService);
    const data = await this.treeholeService.adminQueue();
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '树洞数据看板',
    functionName: 'treeholeAdminStats',
    name: 'treeholeAdminStats',
    path: '/treehole/admin/stats',
    method: 'get',
  })
  @NoAuth()
  async adminStats(@Query('days') days: string) {
    await assertAdmin(this.ctx, this.redisService);
    const data = await this.treeholeService.adminStats(days);
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '导出树洞埋点明细',
    functionName: 'treeholeAdminExport',
    name: 'treeholeAdminExport',
    path: '/treehole/admin/export',
    method: 'get',
  })
  @NoAuth()
  async adminExport(@Query('days') days: string) {
    await assertAdmin(this.ctx, this.redisService);
    const data = await this.treeholeService.adminExport(days);
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '人工处理',
    functionName: 'treeholeAdminReview',
    name: 'treeholeAdminReview',
    path: '/treehole/admin/review',
    method: 'post',
  })
  @NoAuth()
  async adminReview(@Body(ALL) body: any) {
    await assertAdmin(this.ctx, this.redisService);
    const data = await this.treeholeService.adminReview(body || {});
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '下架 / 恢复初始内容',
    functionName: 'treeholeAdminSeeds',
    name: 'treeholeAdminSeeds',
    path: '/treehole/admin/seeds',
    method: 'post',
  })
  @NoAuth()
  async adminSeeds(@Body(ALL) body: { hidden?: boolean }) {
    await assertAdmin(this.ctx, this.redisService);
    const data = await this.treeholeService.adminSeeds(body?.hidden !== false);
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '管理后台看一张纸条（含没公开的）',
    functionName: 'treeholeAdminNote',
    name: 'treeholeAdminNote',
    path: '/treehole/admin/note',
    method: 'get',
  })
  @NoAuth()
  async adminNote(@Query('id') id: string) {
    await assertAdmin(this.ctx, this.redisService);
    const data = await this.treeholeService.adminNote(Number(id));
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '以「树洞管理员」的身份回一张纸条',
    functionName: 'treeholeAdminReply',
    name: 'treeholeAdminReply',
    path: '/treehole/admin/reply',
    method: 'post',
  })
  @NoAuth()
  async adminReply(@Body(ALL) body: any) {
    await assertAdmin(this.ctx, this.redisService);
    const info = await this.user();
    const data = await this.treeholeService.adminReply(
      String(info?.userId || ''),
      body || {}
    );
    return { success: true, data };
  }
}
