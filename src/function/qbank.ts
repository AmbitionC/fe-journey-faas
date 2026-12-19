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
import { R } from '../common/base.error.utils';
import { NoAuth } from '../decorator/noAuth';
import { assertAdmin, resolveUserInfo } from '../common/admin.guard';
import { QbankService } from '../service/qbank';
import { CHOICE_RE, QID_RE, SLUG_RE, isTrack } from '../common/qbank';

const NAME_RE = /^[一-龥A-Za-z0-9/、（）()]{1,24}$/;
const str = (v: unknown, re: RegExp) =>
  typeof v === 'string' && re.test(v) ? v : undefined;

/**
 * 题库（央国企校招 / 考公）：做题引擎。身份只认登录态，不收 body 里的 userId。
 * 列表接口不下发答案和解析；作答接口判题、扣每日免费额度、返回解析。
 */
@Provide()
export class QbankHTTPService {
  @Inject()
  ctx: Context;

  @Inject()
  redisService: RedisService;

  @Inject()
  qbankService: QbankService;

  private async uid(): Promise<string | null> {
    const info = await resolveUserInfo(this.ctx, this.redisService);
    return info?.userId ? String(info.userId) : null;
  }

  private track(v: unknown) {
    if (!isTrack(v)) throw R.validateError('不支持的题库');
    return v;
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '题库目录：卷子列表、考点题量树、我的各考点正确率、今日额度',
    functionName: 'qbankCatalog',
    name: 'qbankCatalog',
    path: '/qbank/catalog',
    method: 'get',
  })
  @NoAuth()
  async catalog(@Query(ALL) query: { track?: string }) {
    const data = await this.qbankService.catalog(
      this.track(query?.track),
      await this.uid()
    );
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description:
      '题库取题（不含答案）：按卷子或模块/题型/考点，顺序/随机/错题/新题',
    functionName: 'qbankQuestions',
    name: 'qbankQuestions',
    path: '/qbank/questions',
    method: 'get',
  })
  @NoAuth()
  async questions(
    @Query(ALL)
    query: {
      track?: string;
      paper?: string;
      module?: string;
      type?: string;
      point?: string;
      mode?: string;
      seed?: string;
      limit?: string;
    }
  ) {
    const mode = ['order', 'random', 'wrong', 'new'].includes(
      String(query?.mode)
    )
      ? String(query.mode)
      : 'order';
    const data = await this.qbankService.pick(
      this.track(query?.track),
      await this.uid(),
      {
        paper: str(query?.paper, SLUG_RE),
        module: str(query?.module, NAME_RE),
        type: str(query?.type, NAME_RE),
        point: str(query?.point, NAME_RE),
      },
      mode,
      Number(query?.seed) || Date.now() % 100000,
      Number(query?.limit) || 20
    );
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '题库作答：判题、记录、扣非会员每日免费额度，返回答案与解析',
    functionName: 'qbankAnswer',
    name: 'qbankAnswer',
    path: '/qbank/answer',
    method: 'post',
  })
  @NoAuth()
  async answer(
    @Body(ALL)
    body: {
      track?: string;
      id?: string;
      choice?: string;
      ms?: number;
      mode?: string;
    }
  ) {
    const uid = await this.uid();
    if (!uid) throw R.unauthorizedError('登录后才能作答');
    const id = str(body?.id, QID_RE);
    const choice = str(String(body?.choice || '').toUpperCase(), CHOICE_RE);
    if (!id || !choice) throw R.validateError('参数不对');
    const data = await this.qbankService.answer(
      uid,
      this.track(body?.track),
      id,
      choice,
      Number(body?.ms) || 0,
      String(body?.mode || '')
    );
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description:
      '题库主观题交卷：AI 按标准答案或通用阅卷维度打分，附标准答案 / AI 推荐答案；非会员每天打分 1 次',
    functionName: 'qbankGrade',
    name: 'qbankGrade',
    path: '/qbank/grade',
    method: 'post',
  })
  @NoAuth()
  async grade(@Body(ALL) body: { track?: string; id?: string; text?: string }) {
    const uid = await this.uid();
    if (!uid) throw R.unauthorizedError('登录后才能作答');
    const id = str(body?.id, QID_RE);
    if (!id || typeof body?.text !== 'string') throw R.validateError('参数不对');
    const data = await this.qbankService.gradeOpen(
      uid,
      this.track(body?.track),
      id,
      body.text.slice(0, 20000)
    );
    return { success: true, data };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '题库错题本：移出一道错题',
    functionName: 'qbankWrongRemove',
    name: 'qbankWrongRemove',
    path: '/qbank/wrong/remove',
    method: 'post',
  })
  @NoAuth()
  async removeWrong(@Body(ALL) body: { track?: string; id?: string }) {
    const uid = await this.uid();
    if (!uid) throw R.unauthorizedError('请先登录');
    const id = str(body?.id, QID_RE);
    if (!id) throw R.validateError('参数不对');
    return {
      success: true,
      data: await this.qbankService.removeWrong(
        uid,
        this.track(body?.track),
        id
      ),
    };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '题库刷题榜：本月 / 累计，按赛道或两赛道合计（未登录也可看）',
    functionName: 'qbankLeaderboard',
    name: 'qbankLeaderboard',
    path: '/qbank/leaderboard',
    method: 'get',
  })
  @NoAuth()
  async leaderboard(@Query(ALL) query: { track?: string; period?: string }) {
    const track = query?.track === 'all' ? 'all' : this.track(query?.track);
    const period = query?.period === 'all' ? 'all' : 'month';
    return {
      success: true,
      data: await this.qbankService.leaderboard(
        track,
        period,
        await this.uid()
      ),
    };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '管理端：题库数据看板（作答量、额度用尽人数、考点正确率）',
    functionName: 'qbankAdminSummary',
    name: 'qbankAdminSummary',
    path: '/qbank/admin/summary',
    method: 'get',
  })
  async adminSummary(@Query(ALL) query: { days?: string }) {
    await assertAdmin(this.ctx, this.redisService);
    const days = Math.min(Math.max(Number(query?.days) || 14, 1), 90);
    return { success: true, data: await this.qbankService.adminSummary(days) };
  }

  @ServerlessTrigger(ServerlessTriggerType.HTTP, {
    description: '管理端：题库发布后立即刷新缓存（不等 15 分钟）',
    functionName: 'qbankAdminRefresh',
    name: 'qbankAdminRefresh',
    path: '/qbank/admin/refresh',
    method: 'post',
  })
  async adminRefresh(@Body(ALL) body: { track?: string }) {
    await assertAdmin(this.ctx, this.redisService);
    const papers = await this.qbankService.allPapers(
      this.track(body?.track),
      true
    );
    return {
      success: true,
      data: {
        papers: papers.length,
        questions: papers.reduce((s, p) => s + p.questions.length, 0),
      },
    };
  }
}
