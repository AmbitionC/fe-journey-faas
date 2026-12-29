import { MidwayConfig } from '@midwayjs/core';
import { resolveLlmModelFromEnv } from './llmModel';
import * as redisStore from 'cache-manager-ioredis';
import { UserEntity } from '../entity/user';
import { InterviewEntity } from '../entity/interview';
import { VisitLogEntity } from '../entity/visitLog';
import { OrderEntity } from '../entity/order';
import { NavConfigEntity } from '../entity/navConfig';
import { OperationsContentEntity } from '../entity/operationsContent';
import { ArticleEntity } from '../entity/article';
import { UserArticleActionEntity } from '../entity/userArticleAction';
import { ArticleViewLogEntity } from '../entity/articleViewLog';
import { AlgorithmProblemEntity } from '../entity/algorithm/problem';
import { AlgorithmTestCaseEntity } from '../entity/algorithm/testCase';
import { AlgorithmTagEntity } from '../entity/algorithm/tag';
import { AlgorithmProblemTagEntity } from '../entity/algorithm/problemTag';
import { AlgorithmSubmissionEntity } from '../entity/algorithm/submission';
import { AlgorithmCodeDraftEntity } from '../entity/algorithm/codeDraft';
import { AlgorithmProblemFlagEntity } from '../entity/algorithm/problemFlag';
import { ArticleAnnotationEntity } from '../entity/articleAnnotation';
import { BookEntity } from '../entity/book';
import { BookOrderEntity } from '../entity/bookOrder';
import { AiUsageLogEntity } from '../entity/aiUsageLog';
import { AiConversationEntity } from '../entity/aiConversation';
import { AiMessageEntity } from '../entity/aiMessage';
import { ArticleReadingStateEntity } from '../entity/articleReadingState';
import { QuizQuestionEntity } from '../entity/quizQuestion';
import { QuizAttemptEntity } from '../entity/quizAttempt';
import { ReviewScheduleEntity } from '../entity/reviewSchedule';
import { EventLogEntity } from '../entity/eventLog';
import { AiCallLogEntity } from '../entity/aiCallLog';
import { EvalReportEntity } from '../entity/evalReport';
import { GrowthStatEntity } from '../entity/growthStat';
import { GrowthReviewEntity } from '../entity/growthReview';
import { UserGoalEntity } from '../entity/userGoal';
import { ArticleContentEntity } from '../entity/articleContent';
import { MemberEntitlementEntity } from '../entity/memberEntitlement';
import { MissionEntity } from '../entity/mission';
import { MissionSubmissionEntity } from '../entity/missionSubmission';
import { MissionReviewEntity } from '../entity/missionReview';
import { SkillScoreEntity } from '../entity/skillScore';
import { LearningPlanEntity } from '../entity/learningPlan';
import { PlanWeekEntity } from '../entity/planWeek';
import { CohortEntity } from '../entity/cohort';
import { CohortMemberEntity } from '../entity/cohortMember';
import { CohortPostEntity } from '../entity/cohortPost';
import { ContentEmbeddingEntity } from '../entity/contentEmbedding';
import { QuestionClusterEntity } from '../entity/questionCluster';
import { LearningPathEntity } from '../entity/learningPath';
import { NotifySubscriptionEntity } from '../entity/notifySubscription';
import {
  OpsTaskEntity,
  ContentHealthReportEntity,
  OpsAuditLogEntity,
  SamplingCheckEntity,
  OpsReviewEntity,
} from '../entity/ops';
import { join } from 'path';
import { readFileSync } from 'fs';

// 本地开发：从 .env.local / .env 读取变量到 process.env（两者均已 gitignore）。
// 生产环境由 FC 环境变量注入，不依赖此文件。需在读取下方 env 常量前执行。
(() => {
  for (const f of ['.env.local', '.env']) {
    try {
      const raw = readFileSync(`${process.cwd()}/${f}`, 'utf8');
      for (const line of raw.split('\n')) {
        const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
        if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
      }
    } catch {
      /* 文件不存在时忽略 */
    }
  }
})();

// PRD-07：数据库/Redis 凭证只从环境变量读取，不在代码中保留任何明文兜底。
// 本地开发：在 .env.local 配置（见 .env.example）；生产：FC 函数环境变量注入。
const DB_HOST = process.env.DB_HOST || '';
const DB_USER = process.env.DB_USER || '';
const DB_PASS = process.env.DB_PASS || '';
const REDIS_HOST = process.env.REDIS_HOST || '';
const REDIS_PASS = process.env.REDIS_PASS || '';

/** 启动期解析一次，供 ai / health.chat 两处复用 */
const LLM_MODELS = resolveLlmModelFromEnv();

export default {
  cors: {
    credentials: true,
    // 白名单制，不反射任意 Origin：credentials:true + 反射是高危组合（一旦引入
    // cookie 认证即成 CSRF）。名单外的跨域请求不下发 CORS 头（返回空串→浏览器拦截）。
    // 额外来源用 CORS_ALLOW_ORIGINS 环境变量补充（逗号分隔完整 origin）。
    origin: (ctx) => {
      const origin: string = ctx.get('origin') || '';
      if (!origin) return '';
      const allow = [
        'https://www.agent-journey.cn',   // fe-journey 主站（deploy.yml 冒烟校验的真实前端域名）
        'https://agent-journey.cn',
        ...(process.env.CORS_ALLOW_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean),
      ];
      try {
        const { hostname, protocol } = new URL(origin);
        const isLocal = hostname === 'localhost' || hostname === '127.0.0.1';
        const isVercel = protocol === 'https:' && hostname.endsWith('.vercel.app');
        if (isLocal || isVercel || allow.includes(origin)) return origin;
      } catch {
        // 非法 Origin 头 → 拒绝
      }
      return '';
    },
    allowMethods: 'GET,HEAD,PUT,POST,DELETE,PATCH,OPTIONS',
    allowHeaders: 'Content-Type,Authorization,Accept,token,X-Health-Token',
  },
  token: {
    expire: 60 * 60 * 24 * 7,
  },
  // 投资数据库：表结构由 invest-model(Python/SQLAlchemy) 唯一拥有。
  // 不注册进 typeorm.dataSource——那样会在应用启动时强制连接，一旦 invest 库
  // 不可达会拖垮整个函数（含登录/验证码等原有功能）。改由 InvestDbService
  // 惰性初始化：首次 /invest/* 请求才连接，失败只影响当次请求。
  investDb: {
    host: DB_HOST,
    port: 3306,
    username: DB_USER,
    password: DB_PASS,
    database: process.env.INVEST_DB_NAME || 'invest',
  },
  // 个人健康管理模块（/health/*）：独立库 + 惰性连接（HealthDbService），
  // 与 investDb 同一解耦模式——不注册全局数据源，库不可达只影响 /health/* 请求。
  healthDb: {
    host: DB_HOST,
    port: 3306,
    username: DB_USER,
    password: DB_PASS,
    database: process.env.HEALTH_DB_NAME || 'health',
  },
  // Personal OS（/pos/*）：个人上下文库（笔记/事件/财务手录/收入/画像/目标），独立 pos 库 + 惰性连接，
  // 与 health/invest 同一解耦模式。鉴权复用 health.apiToken（同一个人、同一前端、同一快捷指令）。
  posDb: {
    host: DB_HOST,
    port: 3306,
    username: DB_USER,
    password: DB_PASS,
    database: process.env.POS_DB_NAME || 'pos',
  },
  health: {
    // 独立访问令牌（前端 + iOS 快捷指令共用）。为空时模块拒绝所有请求。
    apiToken: process.env.HEALTH_API_TOKEN || '',
    // 拍照识别热量：OpenAI 兼容的视觉模型（如 qwen-vl-max / gpt-4o）。未配置则该功能降级。
    vision: {
      baseUrl:
        process.env.HEALTH_VISION_BASE_URL ||
        'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKey: process.env.HEALTH_VISION_API_KEY || '',
      // 配了 key 没配模型、且走 DashScope 默认端点时，默认 qwen-vl-max（少配一个变量也能用）
      model:
        process.env.HEALTH_VISION_MODEL ||
        (process.env.HEALTH_VISION_API_KEY &&
        (process.env.HEALTH_VISION_BASE_URL || 'dashscope').includes('dashscope')
          ? 'qwen-vl-max'
          : ''),
    },
    // 饮食建议文本模型：默认复用全站 LLM 配置（deepseek）。
    chat: {
      baseUrl:
        process.env.HEALTH_CHAT_BASE_URL ||
        (process.env.LLM_PROVIDER === 'openai'
          ? 'https://api.openai.com/v1'
          : 'https://api.deepseek.com'),
      apiKey: process.env.HEALTH_CHAT_API_KEY || process.env.LLM_API_KEY || '',
      model: process.env.HEALTH_CHAT_MODEL || LLM_MODELS.model,
    },
  },
  typeorm: {
    dataSource: {
      default: {
        type: 'mysql',
        host: DB_HOST,
        port: 3306,
        allowPublicKeyRetrieval: true,
        username: DB_USER,
        password: DB_PASS,
        database: 'fe-journey',
        charset: 'utf8mb4',
        // 结构变更走显式迁移；旧实体启动/回退也不能删除新增核实记录。
        synchronize: false,
        dropSchema: false,
        migrationsRun: false,
        logging: true,
        entities: [
          UserEntity, InterviewEntity, VisitLogEntity, OrderEntity, NavConfigEntity, OperationsContentEntity,
          ArticleEntity, UserArticleActionEntity, ArticleViewLogEntity,
          AlgorithmProblemEntity, AlgorithmTestCaseEntity, AlgorithmTagEntity,
          AlgorithmProblemTagEntity, AlgorithmSubmissionEntity, AlgorithmCodeDraftEntity,
          AlgorithmProblemFlagEntity,
          ArticleAnnotationEntity, BookEntity, BookOrderEntity, AiUsageLogEntity,
          AiConversationEntity, AiMessageEntity, ArticleReadingStateEntity,
          QuizQuestionEntity, QuizAttemptEntity, ReviewScheduleEntity,
          EventLogEntity, AiCallLogEntity, UserGoalEntity, LearningPathEntity,
          ArticleContentEntity, MemberEntitlementEntity,
          MissionEntity, MissionSubmissionEntity, MissionReviewEntity, SkillScoreEntity,
          LearningPlanEntity, PlanWeekEntity,
          CohortEntity, CohortMemberEntity, CohortPostEntity,
          ContentEmbeddingEntity, QuestionClusterEntity,
          NotifySubscriptionEntity,
          OpsTaskEntity, ContentHealthReportEntity, OpsAuditLogEntity, SamplingCheckEntity,
          OpsReviewEntity, EvalReportEntity,
          GrowthStatEntity, GrowthReviewEntity,
        ],
      },
    },
  },
  judge0: {
    apiUrl: process.env.JUDGE0_API_URL || 'https://judge0-ce.p.rapidapi.com',
    apiKey: process.env.JUDGE0_API_KEY || '',
    timeout: 10,
    memoryLimit: 128000,
  },
  redis: {
    client: {
      port: 6379,
      host: REDIS_HOST,
      password: REDIS_PASS,
      db: 0,
    },
  },
  cache: {
    store: redisStore,
    options: {
      host: REDIS_HOST,
      password: REDIS_PASS,
      port: 6379,
      db: 0,
      keyPrefix: 'cache:',
      ttl: 100,
    },
  },
  captcha: {
    expirationTime: 3600,
    idPrefix: 'captcha',
  },
  swagger: {
    title: 'Fe Journey API',
    description: 'Fe Journey API 文档',
    version: '1.0.0',
    enableOpenApi: true,
    swaggerPath: '/swagger-ui',
  },
  staticFile: {
    dirs: {
      default: {
        prefix: '/',
        dir: join(__dirname, '../public'),
      },
    },
  },
  ai: {
    provider: process.env.LLM_PROVIDER || 'deepseek',
    apiKey: process.env.LLM_API_KEY || '',
    // 模型名真源在 ./llmModel.ts：2026-11-07 owner 定全部换到 DeepSeek V4.1 Flash（官方模型名就是
    // deepseek-flash，2026-12-25 核对指向 V4.1-Flash-1214）。线上 LLM_MODEL / IRIS_REPORT_MODEL 若还是
    // deepseek-chat / deepseek-v4-flash / deepseek-v4-pro 等旧名会被归一到 Flash 并打一行日志。
    // 非思考 / 思考同一个模型名，思考由请求体 thinking 参数控制（见 proxy.buildRequestBody）；
    // ⚠️ DeepSeek 把 thinking 与 reasoning_effort 都省略时默认**开启**思考，所以非思考必须显式传 disabled。
    model: LLM_MODELS.model,
    // 面试复盘报告（Iris 会员专享、5 点一份、低频长输出）：2026-11-07 起同样走 Flash；可用 IRIS_REPORT_MODEL 覆盖
    reportModel: LLM_MODELS.reportModel,
    rateLimit: {
      freeUserPerDay: parseInt(process.env.AI_RATE_FREE || '10', 10),
      freeWindowSeconds: 86400,
    },
  },
  // 限时免费开关：开启时所有人按会员对待（AI 无限、模拟面试解锁、项目实战全开、隐藏付费入口）。
  // 当前处于全员免费阶段，硬编码为 true——避免线上函数残留的 MEMBERSHIP_FREE 环境变量
  // （历史付费试验遗留值）导致会员被误判非会员而触发每日限流（RATE_LIMIT）。
  // 将来恢复收费：改回 `process.env.MEMBERSHIP_FREE !== 'false'` 并在环境变量里设置即可。
  membership: {
    // 限免截止：北京时间 2026-08-01 00:00 起恢复收费（每次请求实时判定，见 common/membership.ts）
    freeUntil: process.env.MEMBERSHIP_FREE_UNTIL || '2026-08-01T00:00:00+08:00',
    // 应急开关：置 MEMBERSHIP_FREE_FORCE=true 可无视日期强制全员免费（回滚用）
    freeForAll: process.env.MEMBERSHIP_FREE_FORCE === 'true',
  },
  // 教练 agentic 检索（教练地基 P0）：默认关闭，/api/ai/chat/stream 走现有链路。
  // 置 COACH_AGENTIC_ENABLED=true 后，非结构化任务的问答走 agentic 工具循环（带引用/status）。
  coach: {
    agenticEnabled: process.env.COACH_AGENTIC_ENABLED === 'true',
  },
  // 权益网关（PRD-07）：关闭时业务模块回落各自的现有判定；本服务的 isMember/试用发放
  // 始终可用（限免期全员会员）。各业务模块（做题/评审/计划）另有自己的灰度开关。
  entitlement: {
    enabled: process.env.ENTITLEMENT_ENABLED === 'true',
  },
  // Embedding 层（PRD-09 决策 8，阶段 2）：DashScope text-embedding-v4 OpenAI 兼容接口。
  // ⚠️ apiKey 必须是 DashScope（百炼）key，不能复用 DeepSeek 的 LLM_API_KEY——两者端点不同。
  // 未配置 EMBEDDING_API_KEY 时，即便 EMBEDDING_ENABLED=true，EmbeddingService.enabled() 也为 false，
  // 检索第三路直接返回空、不发失败请求（见 embedding/index.ts enabled()）。
  embedding: {
    baseUrl: process.env.EMBEDDING_BASE_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKey: process.env.EMBEDDING_API_KEY || '',
    model: process.env.EMBEDDING_MODEL || 'text-embedding-v4',
  },
  // 一条路各模块灰度开关（默认全关，逐个验证后开启，关时对线上零影响）
  journey: {
    missionEnabled: process.env.MISSION_ENABLED === 'true',
    reviewEnabled: process.env.REVIEW_ENABLED === 'true',
    planEnabled: process.env.PLAN_ENABLED === 'true',
    planAiEnabled: process.env.PLAN_AI_ENABLED === 'true',
    cohortEnabled: process.env.COHORT_ENABLED === 'true',
    embeddingEnabled: process.env.EMBEDDING_ENABLED === 'true',
  },
  syncSecret: process.env.SYNC_SECRET,
  // 增长复盘：内部/自测账号（手机号，即各表 userId），从所有增长口径中排除，
  // 避免创始人自己浏览/自测污染 UV、漏斗、渠道、日趋势等数据。逗号分隔，经 FC
  // 环境变量注入（不写进仓库，避免提交个人手机号）：
  //   GROWTH_INTERNAL_USER_IDS=17394940726,155xxxxxxxx
  growthInternalUserIds: (process.env.GROWTH_INTERNAL_USER_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
} as MidwayConfig;
