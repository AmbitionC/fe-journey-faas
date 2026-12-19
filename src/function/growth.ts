import {
  Provide,
  ServerlessTrigger,
  ServerlessTriggerType,
  Inject,
  Query,
  Body,
  ALL,
  Config,
} from '@midwayjs/core';
import { Context } from '@midwayjs/faas';
import { RedisService } from '@midwayjs/redis';
import { GrowthService } from '../service/growth';
import { MetricsService } from '../service/metrics';
import { TreeholeService } from '../service/treehole';
import { BootcampService } from '../service/bootcamp';
import { NoAuth } from '../decorator/noAuth';
import { resolveUserInfo, assertAdmin } from '../common/admin.guard';
import { R } from '../common/base.error.utils';
import { verifyGithubOidc } from '../common/githubOidc';

/** 允许凭 GitHub Actions 身份令牌拉聚合导出的仓库和受众（每周用量盘点的定时任务） */
const EXPORT_OIDC_AUDIENCE = 'agent-journey-usage-report';
const EXPORT_OIDC_REPOSITORIES = ['ambitionc/agent-journey-projects'];

/**
 * 增长复盘系统接口（全部需管理端登录态）。
 * 使用方法与数据口径：front-end-journey 仓库 docs/growth-review-playbook.md
 */
@Provide()
export class GrowthHTTPService {
  @Inject()
  ctx: Context;

  @Inject()
  growthService: GrowthService;

  @Inject()
  redisService: RedisService;

  @Inject()
  metricsService: MetricsService;

  @Inject()
  treeholeService: TreeholeService;

  @Inject()
  bootcampService: BootcampService;

  @Config('syncSecret')
  syncSecret: string;

  /** 同 ops：聚合 FaaS 下 ctx.userInfo 未必透传，需用请求头 token 反查 Redis 兜底 */
  private async requireLogin(): Promise<string> {
    const info = await resolveUserInfo(this.ctx, this.redisService);
    const userId = info?.userId;
    if (!userId) throw R.unauthorizedError('请先登录');
    return userId;
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '复盘数据一次性导出（只读聚合，x-sync-secret 保护）',
    functionName: 'growthExport',
    name: 'growthExport',
    path: '/growth/export',
    method: 'get',
  })
  @NoAuth()
  async exportReview(
    @Query(ALL) query: { days?: number; excludeUsers?: string }
  ): Promise<any> {
    // 与 /content/sync 同一套密钥头：免登录、无验证码、无 token 过期，
    // 便于外部（如 AI 助手/脚本）一次拉全复盘所需数据。仅返回聚合数字，不含任何个人信息。
    // 2026-12-02 起管理员登录态也可以导出（同为只读聚合）：
    // 复盘的 Agent 在 owner 已登录的浏览器里就能拉全量，不必再找密钥。
    const secret = this.ctx.headers['x-sync-secret'];
    // 2026-12-14 起第三种：私有仓库 agent-journey-projects 的工作流带 GitHub 签发的身份令牌来拉，
    // 这边验签并核对仓库名，不用再往那个仓库复制一份密钥。
    if (!this.syncSecret || secret !== this.syncSecret) {
      const bearer = /^Bearer\s+(\S+)$/i.exec(String(this.ctx.headers['x-github-oidc'] || ''))?.[1];
      let viaOidc = false;
      if (bearer) {
        try {
          await verifyGithubOidc(bearer, {
            audience: EXPORT_OIDC_AUDIENCE,
            repositories: EXPORT_OIDC_REPOSITORIES,
          });
          viaOidc = true;
        } catch (err: any) {
          // 原因写进返回，方便在工作流日志里排查；不含令牌内容
          throw R.unauthorizedError(`GitHub 身份令牌没通过校验：${err?.message || '未知原因'}`);
        }
      }
      if (!viaOidc) {
        try {
          await assertAdmin(this.ctx, this.redisService);
        } catch {
          throw R.unauthorizedError('导出需要有效的 x-sync-secret 或管理员登录');
        }
      }
    }
    const days = Number(query?.days) > 0 ? Number(query.days) : 7;
    // 可选：本次导出额外排除的账号（手机号，逗号分隔），与 config 的
    // GROWTH_INTERNAL_USER_IDS 求并集；便于未配环境变量时先临时拉一份剔除自己的干净数据。
    const excludeUsers = String(query?.excludeUsers || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const [
      dashboard,
      overview,
      funnel,
      pathFunnel,
      channels,
      daily,
      signupAudit,
      aiUsage,
      trialUsage,
      paidBySku,
      events,
      selfReported,
      manuallyVerifiedPdf,
      unverifiedSelfReportedPdf,
      legacyPaidPdf,
      topPaths,
      landingSources,
      serviceModalOpens,
      skill,
      eventBreakdown,
      referral,
    ] = await Promise.all([
        this.metricsService.overview(excludeUsers).catch(() => null),
        this.growthService.overview(excludeUsers).catch(() => null),
        this.growthService.funnel(days, excludeUsers).catch(() => null),
        this.growthService.pathFunnel(days, excludeUsers).catch(() => null),
        this.growthService.channels(days, excludeUsers).catch(() => null),
        this.growthService.daily(days, excludeUsers).catch(() => null),
        this.growthService.signupAudit(days, excludeUsers).catch(() => null),
        this.growthService.aiUsage(days, excludeUsers).catch(() => null),
        this.growthService.trialUsage(days, excludeUsers).catch(() => null),
        this.growthService.paidBySku(days, excludeUsers).catch(() => null),
        // 全量事件计数（非白名单）。channels 只统计 CONVERSION_EVENTS 里的那几个，
        // 2026-09-20 复盘就卡在这上面：上周立的判据是「iris_quota_cta_click ≥ 1」，
        // 而这个新埋点不在白名单里，导出里根本看不到它，自己定的判据自己验不了。
        // 事件名与计数不含任何个人信息，直接全出。
        this.metricsService.events(days, excludeUsers).catch(() => null),
        this.growthService.selfReportedOrders(days, excludeUsers).catch(() => null),
        this.growthService.manuallyVerifiedPdfOrders(days, excludeUsers).catch(() => null),
        this.growthService.unverifiedSelfReportedPdfOrders(days, excludeUsers).catch(() => null),
        this.growthService.legacyPaidPdfOrders(days, excludeUsers).catch(() => null),
        this.growthService.topPaths(days, excludeUsers).catch(() => null),
        this.growthService.landingSources(days, excludeUsers).catch(() => null),
        this.growthService.serviceModalOpens(days, excludeUsers).catch(() => null),
        this.growthService.skillSummary(days, excludeUsers).catch(() => null),
        this.growthService.eventBreakdown(days, excludeUsers).catch(() => null),
        this.growthService.referralSummary(days, excludeUsers).catch(() => null),
      ]);
    // 2026-12-14 owner 问「树洞真的有人用吗、冲刺营有人报名吗」：两个板块的管理看板数字一并导出，
    // 都是聚合计数（已排除内部账号和树洞初始纸条），不含手机号和正文，云端复盘不用再进管理后台。
    const pickCounts = ({ total, active, withdrawn, byStatus, byDay, funnel }: any) => ({
      total,
      active,
      withdrawn,
      byStatus,
      byDay,
      funnel,
    });
    const [treehole, bootcamp, consult] = await Promise.all([
      Promise.resolve()
        .then(() => this.treeholeService.adminStats(days))
        .catch(() => null),
      Promise.resolve()
        .then(() => this.bootcampService.adminStats())
        .then(pickCounts)
        .catch(() => null),
      Promise.resolve()
        .then(() => this.bootcampService.adminStats('consult'))
        .then(pickCounts)
        .catch(() => null),
    ]);
    return {
      success: true,
      data: {
        days,
        excludeUsers,
        generatedAt: new Date().toISOString(),
        dashboard,
        overview,
        funnel,
        pathFunnel,
        channels,
        daily,
        signupAudit,
        aiUsage,
        trialUsage,
        paidBySku,
        events,
        selfReported,
        manuallyVerifiedPdf,
        unverifiedSelfReportedPdf,
        legacyPaidPdf,
        topPaths,
        landingSources,
        serviceModalOpens,
        skill,
        eventBreakdown,
        referral,
        sections: { treehole, bootcamp, consult },
      },
    };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '邀请裂变漏斗（管理员只读，只出计数与脱敏邀请人）',
    functionName: 'growthReferral', name: 'growthReferral', path: '/growth/referral', method: 'get',
  })
  async referral(@Query(ALL) query: { days?: number }) {
    await assertAdmin(this.ctx, this.redisService);
    const days = Math.min(Math.max(Number(query?.days) || 30, 1), 180);
    return { success: true, data: await this.growthService.referralSummary(days) };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '增长北极星概览',
    functionName: 'growthOverview',
    name: 'growthOverview',
    path: '/growth/overview',
    method: 'get',
  })
  async overview() {
    await this.requireLogin();
    const data = await this.growthService.overview();
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '当前 PDF 自报销售日趋势与订单归因（管理员只读）',
    functionName: 'growthPdfSales', name: 'growthPdfSales', path: '/growth/pdf-sales', method: 'get',
  })
  async pdfSales(@Query(ALL) query: { days?: number }) {
    await assertAdmin(this.ctx, this.redisService);
    return { success: true, data: await this.growthService.pdfSales(Number(query?.days)) };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '非会员限看 N 篇影响评估（管理员只读，只出计数）',
    functionName: 'growthReadingQuota', name: 'growthReadingQuota', path: '/growth/reading-quota', method: 'get',
  })
  async readingQuota(@Query(ALL) query: { days?: number; quota?: number }) {
    await assertAdmin(this.ctx, this.redisService);
    const days = Math.min(Math.max(Number(query?.days) || 90, 1), 365);
    const quota = Math.min(Math.max(Number(query?.quota) || 5, 1), 100);
    return { success: true, data: await this.growthService.readingQuotaImpact(days, quota) };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '题卡使用情况：按模块和知识点文章统计打开与答题人数（管理员只读，只出计数）',
    functionName: 'growthPractice', name: 'growthPractice', path: '/growth/practice', method: 'get',
  })
  async practice(@Query(ALL) query: { days?: number }) {
    await assertAdmin(this.ctx, this.redisService);
    const days = Math.min(Math.max(Number(query?.days) || 14, 1), 90);
    return { success: true, data: await this.growthService.practiceSummary(days) };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '转化漏斗',
    functionName: 'growthFunnel',
    name: 'growthFunnel',
    path: '/growth/funnel',
    method: 'get',
  })
  async funnel(@Query(ALL) query: { days?: number }) {
    await this.requireLogin();
    const data = await this.growthService.funnel(Number(query.days) || 30);
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '一条路漏斗（测评→领题→交作业→评审→付费）',
    functionName: 'growthPathFunnel',
    name: 'growthPathFunnel',
    path: '/growth/path-funnel',
    method: 'get',
  })
  async pathFunnel(@Query(ALL) query: { days?: number }) {
    await this.requireLogin();
    const data = await this.growthService.pathFunnel(Number(query.days) || 30);
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '渠道拆解',
    functionName: 'growthChannels',
    name: 'growthChannels',
    path: '/growth/channels',
    method: 'get',
  })
  async channels(@Query(ALL) query: { days?: number }) {
    await this.requireLogin();
    const data = await this.growthService.channels(Number(query.days) || 30);
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '日趋势(uv/收入)',
    functionName: 'growthDaily',
    name: 'growthDaily',
    path: '/growth/daily',
    method: 'get',
  })
  async daily(@Query(ALL) query: { days?: number }) {
    await this.requireLogin();
    const data = await this.growthService.daily(Number(query.days) || 30);
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '手动指标录入(upsert)',
    functionName: 'growthStatSave',
    name: 'growthStatSave',
    path: '/growth/stat/save',
    method: 'post',
  })
  async saveStat(
    @Body(ALL) body: { statDate: string; metric: string; value: number; note?: string }
  ) {
    await this.requireLogin();
    const data = await this.growthService.upsertStat(body);
    return data;
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '手动指标列表',
    functionName: 'growthStatList',
    name: 'growthStatList',
    path: '/growth/stat/list',
    method: 'get',
  })
  async listStats(@Query(ALL) query: { metric?: string; days?: number }) {
    await this.requireLogin();
    const data = await this.growthService.listStats({
      metric: query.metric,
      days: query.days ? Number(query.days) : undefined,
    });
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '删除手动指标',
    functionName: 'growthStatDelete',
    name: 'growthStatDelete',
    path: '/growth/stat/delete',
    method: 'post',
  })
  async deleteStat(@Body(ALL) body: { id: number }) {
    await this.requireLogin();
    const data = await this.growthService.deleteStat(Number(body.id));
    return data;
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '保存复盘记录',
    functionName: 'growthReviewSave',
    name: 'growthReviewSave',
    path: '/growth/review/save',
    method: 'post',
  })
  async saveReview(
    @Body(ALL)
    body: { id?: number; period: string; title: string; content: string; status?: string }
  ) {
    await this.requireLogin();
    const data = await this.growthService.saveReview(body);
    return data;
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '复盘记录列表',
    functionName: 'growthReviewList',
    name: 'growthReviewList',
    path: '/growth/review/list',
    method: 'get',
  })
  async listReviews(@Query(ALL) query: { page?: number; pageSize?: number }) {
    await this.requireLogin();
    const data = await this.growthService.listReviews({
      page: Number(query.page) || 1,
      pageSize: Number(query.pageSize) || 10,
    });
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '删除复盘记录',
    functionName: 'growthReviewDelete',
    name: 'growthReviewDelete',
    path: '/growth/review/delete',
    method: 'post',
  })
  async deleteReview(@Body(ALL) body: { id: number }) {
    await this.requireLogin();
    const data = await this.growthService.deleteReview(Number(body.id));
    return data;
  }
}
