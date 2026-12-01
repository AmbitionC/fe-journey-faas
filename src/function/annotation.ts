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
import {
  CreateAnnotationDTO,
  QueryAnnotationsDTO,
  DeleteAnnotationDTO,
} from '../dto/annotation';

@Provide()
export class AnnotationHTTPService {
  @Inject()
  ctx: Context;

  @Inject()
  annotationService: AnnotationService;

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
}
