import { timingSafeEqual } from 'crypto';
import {
  ALL,
  Body,
  Config,
  Inject,
  Provide,
  Query,
  ServerlessTrigger,
  ServerlessTriggerType,
} from '@midwayjs/core';
import { Context } from '@midwayjs/faas';
import { RedisService } from '@midwayjs/redis';
import { assertAdmin, resolveUserInfo } from '../common/admin.guard';
import { NoAuth } from '../decorator/noAuth';
import { XhsOpsService } from '../service/xhsOps';

function secretMatches(expected: string, actual: string): boolean {
  if (!expected || !actual) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

@Provide()
export class XhsOpsHTTPService {
  @Inject()
  ctx: Context;

  @Inject()
  redisService: RedisService;

  @Inject()
  xhsOps: XhsOpsService;

  @Config('syncSecret')
  syncSecret: string;

  private async runAdmin<T>(fn: (actor: string) => Promise<T>) {
    this.ctx.set('Cache-Control', 'private, no-store');
    await assertAdmin(this.ctx, this.redisService);
    const info = await resolveUserInfo(this.ctx, this.redisService);
    const data = await fn(String(info?.userId || 'admin'));
    return { success: true, data };
  }

  private async assertCronOrRunner(secret?: string): Promise<boolean> {
    const expected = this.syncSecret || process.env.SYNC_SECRET || '';
    const headerSecret = String(
      this.ctx.header?.['x-sync-secret'] ||
        this.ctx.header?.['x-xhs-runner-token'] ||
        secret ||
        ''
    ).trim();
    if (secretMatches(expected, headerSecret)) {
      return true;
    }
    if (headerSecret.startsWith('xrt_')) {
      const ok = await this.xhsOps.verifyRunnerToken(headerSecret);
      if (ok) return true;
    }
    this.ctx.status = 401;
    return false;
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    functionName: 'xhsOpsOverview',
    path: '/xhs-ops/overview',
    method: 'get',
  })
  async overview() {
    return this.runAdmin(() => this.xhsOps.overview());
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    functionName: 'xhsOpsTopics',
    path: '/xhs-ops/topics',
    method: 'get',
  })
  async topics(@Query(ALL) query: any) {
    return this.runAdmin(() =>
      this.xhsOps.listTopics({
        status: query?.status,
        q: query?.q,
        limit: query?.limit ? Number(query.limit) : undefined,
      })
    );
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    functionName: 'xhsOpsTopicsCollect',
    path: '/xhs-ops/topics/collect',
    method: 'post',
  })
  async collectTopics(@Body(ALL) body: any) {
    return this.runAdmin(() =>
      this.xhsOps.collectHotTopics(body?.limit ? Number(body.limit) : 15)
    );
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    functionName: 'xhsOpsTopicsAdd',
    path: '/xhs-ops/topics/add',
    method: 'post',
  })
  async addTopic(@Body(ALL) body: any) {
    return this.runAdmin(() => this.xhsOps.addManualTopic(body || {}));
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    functionName: 'xhsOpsTopicsUpdate',
    path: '/xhs-ops/topics/update',
    method: 'post',
  })
  async updateTopic(@Body(ALL) body: any) {
    return this.runAdmin(() => this.xhsOps.updateTopic(body || {}));
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    functionName: 'xhsOpsInterviews',
    path: '/xhs-ops/interviews',
    method: 'get',
  })
  async interviews(@Query(ALL) query: any) {
    return this.runAdmin(() =>
      this.xhsOps.listSiteInterviews({
        q: query?.q,
        company: query?.company,
        unusedOnly: query?.unusedOnly === 'true' || query?.unusedOnly === '1',
        limit: query?.limit ? Number(query.limit) : undefined,
      })
    );
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    functionName: 'xhsOpsPosts',
    path: '/xhs-ops/posts',
    method: 'get',
  })
  async posts(@Query(ALL) query: any) {
    return this.runAdmin(() =>
      this.xhsOps.listPosts({
        status: query?.status,
        channel: query?.channel,
        q: query?.q,
        limit: query?.limit ? Number(query.limit) : undefined,
      })
    );
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    functionName: 'xhsOpsPostDetail',
    path: '/xhs-ops/posts/detail',
    method: 'get',
  })
  async postDetail(@Query('id') id: string) {
    return this.runAdmin(() => this.xhsOps.getPost(id));
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    functionName: 'xhsOpsPostSave',
    path: '/xhs-ops/posts/save',
    method: 'post',
  })
  async savePost(@Body(ALL) body: any) {
    return this.runAdmin(() => this.xhsOps.savePost(body || {}));
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    functionName: 'xhsOpsPostStatus',
    path: '/xhs-ops/posts/status',
    method: 'post',
  })
  async postStatus(@Body(ALL) body: any) {
    return this.runAdmin(() => this.xhsOps.updatePostStatus(body || {}));
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    functionName: 'xhsOpsGenerate',
    path: '/xhs-ops/generate',
    method: 'post',
  })
  async generate(@Body(ALL) body: any) {
    return this.runAdmin(actor => this.xhsOps.generatePost(body || {}, actor));
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    functionName: 'xhsOpsRewrite',
    path: '/xhs-ops/rewrite',
    method: 'post',
  })
  async rewrite(@Body(ALL) body: any) {
    return this.runAdmin(actor => this.xhsOps.rewritePost(body || {}, actor));
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    functionName: 'xhsOpsRunnerTokenStatus',
    path: '/xhs-ops/runner-token/status',
    method: 'get',
  })
  async runnerTokenStatus() {
    return this.runAdmin(() => this.xhsOps.runnerTokenStatus());
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    functionName: 'xhsOpsRunnerTokenIssue',
    path: '/xhs-ops/runner-token/issue',
    method: 'post',
  })
  async runnerTokenIssue(@Body(ALL) body: any) {
    return this.runAdmin(() => this.xhsOps.issueRunnerToken(body?.label));
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    functionName: 'xhsOpsAssetsUpload',
    path: '/xhs-ops/assets/upload',
    method: 'post',
  })
  @NoAuth()
  async uploadAsset(@Body(ALL) body: any, @Query('secret') secret?: string) {
    this.ctx.set('Cache-Control', 'private, no-store');
    const hasCron = await this.assertCronOrRunner(secret);
    if (!hasCron) {
      this.ctx.status = 200;
      await assertAdmin(this.ctx, this.redisService);
    }
    const data = await this.xhsOps.uploadImageBase64(body || {});
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    functionName: 'xhsOpsAssetsDownload',
    path: '/xhs-ops/assets/download',
    method: 'get',
  })
  async downloadAsset(@Query('key') key: string) {
    return this.runAdmin(async () => {
      const asset = await this.xhsOps.downloadAsset(key);
      return {
        base64: asset.buffer.toString('base64'),
        contentType: asset.contentType,
      };
    });
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    functionName: 'xhsOpsCronCandidates',
    path: '/xhs-ops/cron/candidates',
    method: 'get',
  })
  @NoAuth()
  async cronCandidates(
    @Query('secret') secret?: string,
    @Query('limit') limit?: string
  ) {
    if (!(await this.assertCronOrRunner(secret))) {
      return { success: false, message: '未授权' };
    }
    const data = await this.xhsOps.listCronCandidates(
      limit ? Number(limit) : 15
    );
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    functionName: 'xhsOpsCronIngest',
    path: '/xhs-ops/cron/ingest',
    method: 'post',
  })
  @NoAuth()
  async cronIngest(@Body(ALL) body: any, @Query('secret') secret?: string) {
    if (!(await this.assertCronOrRunner(secret))) {
      return { success: false, message: '未授权' };
    }
    const data = await this.xhsOps.ingestCodexPost(body || {});
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    functionName: 'xhsOpsCronDeletePost',
    path: '/xhs-ops/cron/delete-post',
    method: 'post',
  })
  @NoAuth()
  async cronDeletePost(@Body(ALL) body: any, @Query('secret') secret?: string) {
    if (!(await this.assertCronOrRunner(secret))) {
      return { success: false, message: '未授权' };
    }
    const data = await this.xhsOps.updatePostStatus({
      id: String(body?.id || ''),
      delete: true,
    });
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    functionName: 'xhsOpsCronCollect',
    path: '/xhs-ops/cron/collect',
    method: 'post',
  })
  @NoAuth()
  async cronCollect(@Query('secret') secret?: string) {
    if (!(await this.assertCronOrRunner(secret))) {
      return { success: false, message: '未授权' };
    }
    const data = await this.xhsOps.collectHotTopics(20);
    return {
      success: true,
      data: {
        inserted: data.inserted,
        updated: data.updated,
        total: data.total,
      },
    };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    functionName: 'xhsOpsCronDaily',
    path: '/xhs-ops/cron/daily',
    method: 'post',
  })
  @NoAuth()
  async cronDaily(@Query('secret') secret?: string) {
    if (!(await this.assertCronOrRunner(secret))) {
      return { success: false, message: '未授权' };
    }
    const data = await this.xhsOps.runDailyCron('xhs-cron');
    return { success: true, data };
  }
}
