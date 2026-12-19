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
import { BootcampService } from '../service/bootcamp';
import { MetricsService } from '../service/metrics';
import { resolveUserInfo, assertAdmin } from '../common/admin.guard';
import { R } from '../common/base.error.utils';
import { NoAuth } from '../decorator/noAuth';

/**
 * 上线冲刺营意向登记（/bootcamp/*）。
 * 介绍页未登录可看；登记 / 修改 / 撤回要登录。管理员接口只给管理后台用，主站不调。
 */
@Provide()
export class BootcampHTTPService {
  @Inject()
  ctx: Context;

  @Inject()
  redisService: RedisService;

  @Inject()
  bootcampService: BootcampService;

  @Inject()
  metricsService: MetricsService;

  private async mustUser(): Promise<string> {
    const info = await resolveUserInfo(this.ctx, this.redisService);
    if (!info?.userId) throw R.unauthorizedError('登录后才能登记意向');
    return String(info.userId);
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '冲刺营介绍与我的登记',
    functionName: 'bootcampInfo',
    name: 'bootcampInfo',
    path: '/bootcamp/info',
    method: 'get',
  })
  @NoAuth()
  async info() {
    const info = await resolveUserInfo(this.ctx, this.redisService);
    const data = await this.bootcampService.info(
      info?.userId ? String(info.userId) : undefined
    );
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '冲刺营意向登记 / 修改',
    functionName: 'bootcampIntent',
    name: 'bootcampIntent',
    path: '/bootcamp/intent',
    method: 'post',
  })
  @NoAuth()
  async intent(@Body(ALL) body: any) {
    const userId = await this.mustUser();
    const data = await this.bootcampService.submit(userId, body || {});
    this.metricsService
      .track({
        userId,
        event: data.created ? 'bootcamp_intent_submit' : 'bootcamp_intent_update',
        props: { source: body?.source ? String(body.source).slice(0, 64) : '' },
      })
      .catch(() => undefined);
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '冲刺营意向撤回',
    functionName: 'bootcampWithdraw',
    name: 'bootcampWithdraw',
    path: '/bootcamp/intent/withdraw',
    method: 'post',
  })
  @NoAuth()
  async withdraw() {
    const userId = await this.mustUser();
    const data = await this.bootcampService.withdraw(userId);
    this.metricsService
      .track({ userId, event: 'bootcamp_intent_withdraw' })
      .catch(() => undefined);
    return { success: true, data };
  }

  // ---- 一对一咨询 / 模拟面试报名（服务页约满卡片上的「报名」，2026-12-14） ----

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '一对一咨询报名：选项与我的报名',
    functionName: 'consultInfo',
    name: 'consultInfo',
    path: '/bootcamp/consult/info',
    method: 'get',
  })
  @NoAuth()
  async consultInfo() {
    const info = await resolveUserInfo(this.ctx, this.redisService);
    const data = await this.bootcampService.consultInfo(
      info?.userId ? String(info.userId) : undefined
    );
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '一对一咨询报名 / 修改',
    functionName: 'consultIntent',
    name: 'consultIntent',
    path: '/bootcamp/consult/intent',
    method: 'post',
  })
  @NoAuth()
  async consultIntent(@Body(ALL) body: any) {
    const userId = await this.mustUser();
    const data = await this.bootcampService.consultSubmit(userId, body || {});
    this.metricsService
      .track({
        userId,
        event: data.created ? 'consult_intent_submit' : 'consult_intent_update',
        props: { source: body?.source ? String(body.source).slice(0, 64) : '' },
      })
      .catch(() => undefined);
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '一对一咨询报名撤回',
    functionName: 'consultWithdraw',
    name: 'consultWithdraw',
    path: '/bootcamp/consult/withdraw',
    method: 'post',
  })
  @NoAuth()
  async consultWithdraw() {
    const userId = await this.mustUser();
    const data = await this.bootcampService.consultWithdraw(userId);
    this.metricsService
      .track({ userId, event: 'consult_intent_withdraw' })
      .catch(() => undefined);
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '冲刺营意向列表（管理后台）',
    functionName: 'bootcampAdminList',
    name: 'bootcampAdminList',
    path: '/bootcamp/admin/list',
    method: 'get',
  })
  @NoAuth()
  async adminList(@Query('kind') kind?: string) {
    await assertAdmin(this.ctx, this.redisService);
    return { success: true, data: await this.bootcampService.adminList(kind) };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '冲刺营意向看板（管理后台）',
    functionName: 'bootcampAdminStats',
    name: 'bootcampAdminStats',
    path: '/bootcamp/admin/stats',
    method: 'get',
  })
  @NoAuth()
  async adminStats(@Query('kind') kind?: string) {
    await assertAdmin(this.ctx, this.redisService);
    return { success: true, data: await this.bootcampService.adminStats(kind) };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '冲刺营意向改状态（管理后台）',
    functionName: 'bootcampAdminStatus',
    name: 'bootcampAdminStatus',
    path: '/bootcamp/admin/status',
    method: 'post',
  })
  @NoAuth()
  async adminStatus(
    @Body(ALL) body: { id?: number; status?: string; adminNote?: string }
  ) {
    await assertAdmin(this.ctx, this.redisService);
    const data = await this.bootcampService.adminSetStatus(
      Number(body?.id),
      String(body?.status || ''),
      body?.adminNote
    );
    return { success: true, data };
  }
}
