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
import { AnnotationService } from '../service/annotation';
import { NoAuth } from '../decorator/noAuth';
import { R } from '../common/base.error.utils';
import { RedisService } from '@midwayjs/redis';
import { assertAdmin } from '../common/admin.guard';
import {
  CreateAnnotationDTO,
  QueryAnnotationsDTO,
  DeleteAnnotationDTO,
  AnnotationPrivateDTO,
  AnnotationLikeDTO,
  AnnotationRepliesDTO,
  AnnotationReplyDTO,
  AnnotationReplyDeleteDTO,
  AnnotationReportDTO,
} from '../dto/annotation';

@Provide()
export class AnnotationHTTPService {
  @Inject()
  ctx: Context;

  @Inject()
  annotationService: AnnotationService;

  @Inject()
  redisService: RedisService;

  /**
   * 只认登录态，不认请求体里的 userId：这些路径在网关层并不强制登录（见 middleware/auth.ts），
   * 早先「body.userId 优先」等于谁都能冒名写、按 id 删别人的划线。
   */
  private loginUserId(): string {
    const userId = (this.ctx as any).userInfo?.userId;
    if (!userId) throw R.unauthorizedError('请先登录');
    return String(userId);
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '创建标注（划线/笔记）',
    functionName: 'createAnnotation',
    name: 'createAnnotation',
    path: '/article/annotation',
    method: 'post',
  })
  async createAnnotation(@Body(ALL) body: CreateAnnotationDTO) {
    const data = await this.annotationService.createAnnotation(
      this.loginUserId(),
      body
    );
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '获取文章的所有标注',
    functionName: 'getAnnotations',
    name: 'getAnnotations',
    path: '/article/annotations',
    method: 'get',
  })
  @NoAuth()
  async getAnnotations(@Query(ALL) query: QueryAnnotationsDTO) {
    const data = await this.annotationService.getAnnotations(
      query.articleKey,
      query.module,
      (this.ctx as any).userInfo?.userId || ''
    );
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '删除标注',
    functionName: 'deleteAnnotation',
    name: 'deleteAnnotation',
    path: '/article/annotation/delete',
    method: 'post',
  })
  async deleteAnnotation(@Body(ALL) body: DeleteAnnotationDTO) {
    const data = await this.annotationService.deleteAnnotation(
      body.id,
      this.loginUserId()
    );
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '想法设为仅自己可见 / 公开',
    functionName: 'setAnnotationPrivate',
    name: 'setAnnotationPrivate',
    path: '/article/annotation/private',
    method: 'post',
  })
  async setPrivate(@Body(ALL) body: AnnotationPrivateDTO) {
    const data = await this.annotationService.setPrivate(
      body.id,
      this.loginUserId(),
      !!body.private
    );
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '给想法 / 回复点赞（再点取消）',
    functionName: 'likeAnnotation',
    name: 'likeAnnotation',
    path: '/article/annotation/like',
    method: 'post',
  })
  async like(@Body(ALL) body: AnnotationLikeDTO) {
    const data = await this.annotationService.toggleLike(
      this.loginUserId(),
      body.type,
      body.id,
      body.path
    );
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '一条想法下的回复',
    functionName: 'annotationReplies',
    name: 'annotationReplies',
    path: '/article/annotation/replies',
    method: 'get',
  })
  @NoAuth()
  async replies(@Query(ALL) query: AnnotationRepliesDTO) {
    const data = await this.annotationService.listReplies(
      Number(query.annotationId),
      (this.ctx as any).userInfo?.userId || ''
    );
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '回复想法',
    functionName: 'replyAnnotation',
    name: 'replyAnnotation',
    path: '/article/annotation/reply',
    method: 'post',
  })
  async reply(@Body(ALL) body: AnnotationReplyDTO) {
    const data = await this.annotationService.addReply(
      this.loginUserId(),
      body
    );
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '删除回复',
    functionName: 'deleteAnnotationReply',
    name: 'deleteAnnotationReply',
    path: '/article/annotation/reply/delete',
    method: 'post',
  })
  async deleteReply(@Body(ALL) body: AnnotationReplyDeleteDTO) {
    const data = await this.annotationService.deleteReply(
      body.id,
      this.loginUserId()
    );
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '举报想法 / 回复',
    functionName: 'reportAnnotation',
    name: 'reportAnnotation',
    path: '/article/annotation/report',
    method: 'post',
  })
  async report(@Body(ALL) body: AnnotationReportDTO) {
    const data = await this.annotationService.report(
      this.loginUserId(),
      body.type,
      body.id,
      body.reason || ''
    );
    return { success: true, data };
  }

  // ---- 以下接口只给管理后台（front-end-journey-manager 的「划线互动」页）用 ----

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '划线互动：举报与待审队列',
    functionName: 'annotationAdminQueue',
    name: 'annotationAdminQueue',
    path: '/article/annotation/admin/queue',
    method: 'get',
  })
  @NoAuth()
  async adminQueue() {
    await assertAdmin(this.ctx, this.redisService);
    const data = await this.annotationService.adminQueue();
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '划线互动：处理举报（恢复 / 移除）',
    functionName: 'annotationAdminReview',
    name: 'annotationAdminReview',
    path: '/article/annotation/admin/review',
    method: 'post',
  })
  @NoAuth()
  async adminReview(@Body(ALL) body: any) {
    await assertAdmin(this.ctx, this.redisService);
    const data = await this.annotationService.adminReview(body || {});
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '划线互动：数据看板',
    functionName: 'annotationAdminStats',
    name: 'annotationAdminStats',
    path: '/article/annotation/admin/stats',
    method: 'get',
  })
  @NoAuth()
  async adminStats(@Query('days') days: string) {
    await assertAdmin(this.ctx, this.redisService);
    const data = await this.annotationService.adminStats(days);
    return { success: true, data };
  }
}
