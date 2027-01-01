import { Inject, Provide } from '@midwayjs/core';
import { nanoid } from 'nanoid';
import { R } from '../../common/base.error.utils';
import { AiProxyService } from '../ai/proxy';
import { OssService } from '../content/oss';
import { InterviewQuestionIndexService } from '../interview/questionIndex';
import { fetchNowcoderHotTopics, stableSourceId, stripHtml } from './collector';
import {
  GeneratedDraftPayload,
  buildFallbackInterviewPost,
  buildGuidePostPrompt,
  buildInterviewPostPrompt,
  buildOpinionPostPrompt,
  buildRewritePrompt,
  normalizeGeneratedDraft,
} from './prompts';
import { SavePostInput, XhsOpsStore } from './store';
import {
  XhsChannel,
  XhsInterviewSummary,
  XhsPost,
  XhsPostImage,
  XhsPostStatus,
  XhsSlide,
  XhsSourceType,
  XhsTopic,
  XhsTopicStatus,
  beijingDate,
  cleanAltTitles,
  cleanImages,
  cleanTags,
  dePangu,
  normalizeChannel,
} from './types';

const OSS_PUBLIC_BASE = `https://${
  process.env.OSS_BUCKET || 'font-end-journey-resources'
}.${process.env.OSS_REGION || 'oss-cn-hangzhou'}.aliyuncs.com`;

const TIER1_COMPANY_RE =
  /(字节|bytedance|阿里|淘天|alibaba|腾讯|tencent|美团|meituan|快手|kuaishou|小红书|xiaohongshu|百度|baidu|京东|jd|华为|huawei|拼多多|pdd|米哈游|mihoyo|小米|xiaomi|网易|netease|蚂蚁|ant|deepseek|智谱|minimax|月之暗面|kimi|商汤|阶跃)/i;
const HR_CHITCHAT_RE =
  /(老家|哪边人|为什么来|最快到岗|能实习多久|职业发展规划|期望薪资|有什么想了解|反问|目前人在哪|还投了哪)/;

/** 评估面经作为小红书选题的工程含金量：优先大厂、高技术题密度，降权纯 HR 寒暄水帖 */
export function scoreInterviewCandidate(art: {
  articleKey: string;
  title: string;
  company: string;
  questions: { question: string }[];
}): number {
  const total = art.questions.length;
  if (total < 4) return -100;
  const techCount = art.questions.filter(
    q => !HR_CHITCHAT_RE.test(q.question)
  ).length;
  const techRatio = techCount / total;
  let score = 0;
  if (TIER1_COMPANY_RE.test(`${art.company} ${art.title} ${art.articleKey}`)) {
    score += 40;
  }
  if (
    /(agent|ai|大模型|llm|rag|mcp|多智能体)/i.test(
      `${art.title} ${art.articleKey}`
    )
  ) {
    score += 20;
  }
  if (techCount >= 8 && total <= 22) score += 25;
  else if (techCount >= 6) score += 10;
  if (techRatio < 0.65) score -= 45;
  score += Math.min(techCount, 18);
  return score;
}

function buildFallbackOpinionPost(
  topic: Pick<XhsTopic, 'title' | 'excerpt' | 'heat'>,
  angleNote?: string
): GeneratedDraftPayload {
  const shortTitle = topic.title.slice(0, 20);
  return {
    title: shortTitle,
    altTitles: [shortTitle],
    body: [
      `刷到一条挺真实的求职讨论：${topic.title}。`,
      angleNote ? angleNote : topic.excerpt.slice(0, 140),
      '核心拆解和可执行建议放在后面两张图里了，有类似经历的欢迎在评论区聊聊。',
    ].join('\n\n'),
    tags: cleanTags([
      '求职实话',
      '校招求职',
      '实习避坑',
      '程序员求职',
      '面试准备',
    ]),
    slides: [
      {
        type: 'cover',
        badge: '求职实话 · 热帖拆解',
        meta: '求职讨论',
        title: topic.title.slice(0, 18),
        subtitle: (angleNote || '从真实处境拆出能直接落地的判断').slice(0, 26),
        cardLabel: '原帖关键细节',
        mode: 'quote',
        quoteMetaLeft: '公开求职讨论摘录',
        quoteMetaRight: topic.heat ? `热度 ${topic.heat}` : '热议话题',
        quoteText: topic.excerpt.slice(0, 90) || topic.title,
        verdictTag: '直白判断',
        verdictText: (
          angleNote || '先分清表面焦虑和真正卡点，再决定下一步动作。'
        ).slice(0, 48),
        footerHint: '右滑看具体拆解 →',
      },
      {
        type: 'points',
        badge: '求职实话 · 热帖拆解',
        title: '核心问题拆解',
        subtitle: '先看清现状，别盲目内耗',
        cards: [
          {
            badge: '01',
            title: '把可控和不可控分开',
            body:
              topic.excerpt.slice(0, 120) || '先把眼前能验证的变量单独测出来。',
          },
          {
            badge: '02',
            title: '小批量验证而不是盲目硬扛',
            body: '先按最关键的一个改动做小范围测试，观察真实反馈后再扩大投入。',
          },
        ],
        footerHint: '评论区聊聊你的看法',
      },
    ],
  };
}

function buildFallbackGuidePost(
  topicText: string,
  angleNote?: string
): GeneratedDraftPayload {
  const shortTitle = topicText.trim().slice(0, 20) || 'Agent 面试高频考点速通';
  return {
    title: shortTitle,
    altTitles: [shortTitle],
    body: [
      `整理了一份「${shortTitle}」速通清单，把面试里最容易答飘的边界拆清楚。`,
      angleNote || '重点和自查项都在后面几张图里，备面直接存图对照练。',
      '完整真题和练习都在 Agent Journey，欢迎按需自取。',
    ].join('\n\n'),
    tags: cleanTags([
      'Agent面试',
      '考点速通',
      '大模型应用开发',
      '程序员面试',
      '校招准备',
    ]),
    slides: [
      {
        type: 'cover',
        badge: '考点速通 · 干货合集',
        meta: '收藏备面',
        title: shortTitle,
        subtitle: (angleNote || '把最容易答飘的工程边界一次理清').slice(0, 26),
        cardLabel: '本篇速通重点',
        mode: 'bullets',
        items: [
          { badge: '01', text: '先分清核心概念与真实适用边界' },
          { badge: '02', text: '避开最常见的面试套话与误区' },
          { badge: '03', text: '给出可以直接开口讲的验收指标' },
        ],
        verdictTag: '备面建议',
        verdictText: '背定义不如讲透一个真实场景和边界条件',
        verdictRight: '建议收藏',
        footerHint: '右滑看完整拆解 →',
      },
      {
        type: 'points',
        badge: '考点速通 · 干货合集',
        title: '面试怎么答才不飘？',
        subtitle: '按「场景 → 取舍 → 验收」三步展开',
        cards: [
          {
            badge: '01',
            title: '先落到具体业务约束',
            body: topicText.slice(0, 120),
          },
          {
            badge: '02',
            title: '主动补上失败兜底与指标',
            body: '每个方案说清什么情况下会失效、怎么降级以及用什么指标验证效果。',
          },
        ],
        footerHint: '需要哪类考点合集欢迎评论区点单',
      },
    ],
  };
}

@Provide()
export class XhsOpsService {
  @Inject()
  store: XhsOpsStore;

  @Inject()
  interviewIndex: InterviewQuestionIndexService;

  @Inject()
  aiProxy: AiProxyService;

  @Inject()
  ossService: OssService;

  async overview() {
    const [counts, idx] = await Promise.all([
      this.store.overview(),
      this.interviewIndex.load().catch(() => ({ index: [] as any[] })),
    ]);
    return {
      ...counts,
      siteInterviews: idx.index.length,
      today: beijingDate(),
    };
  }

  async issueRunnerToken(label?: string) {
    return this.store.issueRunnerToken(label);
  }

  async verifyRunnerToken(rawToken: string) {
    return this.store.verifyRunnerToken(rawToken);
  }

  async runnerTokenStatus() {
    return this.store.runnerTokenStatus();
  }

  async listTopics(query: { status?: string; q?: string; limit?: number }) {
    return this.store.listTopics(query);
  }

  async collectHotTopics(limit = 15) {
    const items = await fetchNowcoderHotTopics(limit);
    const result = await this.store.upsertTopics(items);
    const topics = await this.store.listTopics({ limit: 60 });
    return { ...result, topics };
  }

  async addManualTopic(input: {
    url?: string;
    title: string;
    excerpt?: string;
    angleNote?: string;
    platform?: string;
  }) {
    const title = stripHtml(input.title || '').slice(0, 200);
    if (!title) throw R.error('请填写热帖标题');
    const url =
      String(input.url || '')
        .trim()
        .slice(0, 255) || `manual://topic/${Date.now()}`;
    const excerpt = stripHtml(input.excerpt || title).slice(0, 4000);
    const sourceId = stableSourceId(
      url === `manual://topic/${Date.now()}` ? `${title}:${Date.now()}` : url
    );
    await this.store.upsertTopics([
      {
        sourceId,
        platform: input.platform || 'manual',
        url,
        title,
        excerpt,
        heat: 100,
        angleNote: String(input.angleNote || '').trim(),
      },
    ]);
    return this.store.listTopics({ limit: 60 });
  }

  async updateTopic(input: {
    id: string;
    status?: XhsTopicStatus;
    angleNote?: string;
    delete?: boolean;
  }) {
    if (!input.id) throw R.error('缺少选题 ID');
    if (input.delete) {
      await this.store.deleteTopic(input.id);
      return { deleted: true };
    }
    const row = await this.store.updateTopic(input.id, {
      status: input.status,
      angleNote: input.angleNote,
    });
    if (!row) throw R.error('选题不存在');
    return row;
  }

  async listSiteInterviews(query: {
    q?: string;
    unusedOnly?: boolean;
    company?: string;
    limit?: number;
  }): Promise<XhsInterviewSummary[]> {
    const [loaded, usedMap] = await Promise.all([
      this.interviewIndex.load(),
      this.store.usedInterviewKeys(),
    ]);
    const kw = String(query.q || '')
      .trim()
      .toLowerCase();
    const company = String(query.company || '')
      .trim()
      .toLowerCase();
    const limit = Math.min(Math.max(Number(query.limit) || 80, 1), 300);

    // 默认按工程含金量（大厂 + 高技术题占比 + AI/Agent 相关）与新旧排序，避免低质 HR 寒暄面经排前面
    const matched = [...loaded.index]
      .reverse()
      .filter(art => {
        const used = usedMap.get(art.articleKey);
        if (query.unusedOnly && used) return false;
        if (company && !art.company.toLowerCase().includes(company))
          return false;
        if (kw) {
          const hay = `${art.company} ${art.title} ${
            art.articleKey
          } ${art.questions.map(q => q.question).join(' ')}`.toLowerCase();
          if (!hay.includes(kw)) return false;
        }
        return true;
      })
      .sort((a, b) => scoreInterviewCandidate(b) - scoreInterviewCandidate(a))
      .slice(0, limit);

    return matched.map(art => {
      const used = usedMap.get(art.articleKey);
      return {
        articleKey: art.articleKey,
        title: art.title,
        company: art.company,
        questionCount: art.questions.length,
        questions: art.questions.map((q, i) => ({
          index: i + 1,
          question: q.question,
          answer: q.answer,
          key: q.key,
        })),
        usedPostId: used?.postId || null,
        usedStatus: used?.status || null,
      };
    });
  }

  /** 上传小红书配图（Codex CLI gpt-image-2 生成图或后台人工换图）至 OSS，返回公开直链与 key */
  async uploadImageBase64(input: {
    base64: string;
    ext?: string;
    prefix?: string;
  }): Promise<{ key: string; url: string; size: number; contentType: string }> {
    const raw = String(input.base64 || '').trim();
    if (!raw) throw R.error('缺少图片数据');
    const dataUrlMatch = /^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i.exec(
      raw
    );
    const b64Body = dataUrlMatch ? dataUrlMatch[2] : raw;
    const rawExt = (
      dataUrlMatch?.[1] || String(input.ext || 'png').replace(/^\./, '')
    ).toLowerCase();
    const ext = rawExt === 'jpeg' ? 'jpg' : rawExt;
    if (!['png', 'jpg', 'webp'].includes(ext)) {
      throw R.error('仅支持 png / jpg / webp 图片');
    }
    const buf = Buffer.from(b64Body, 'base64');
    if (!buf.length || buf.length > 15 * 1024 * 1024) {
      throw R.error('图片大小异常（需在 1B – 15MB 之间）');
    }
    const day = beijingDate().replace(/-/g, '');
    const safePrefix = String(input.prefix || 'xhs-ops')
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 24);
    const relName = `${safePrefix || 'xhs-ops'}/${day}/${nanoid(12)}.${ext}`;
    const objKey = await this.ossService.putImage(relName, buf);
    return {
      key: objKey,
      url: `${OSS_PUBLIC_BASE}/${objKey}`,
      size: buf.length,
      contentType:
        ext === 'jpg'
          ? 'image/jpeg'
          : ext === 'webp'
          ? 'image/webp'
          : 'image/png',
    };
  }

  /** 安全代理下载 images/xhs-ops/ 下的 OSS 图片（供管理后台绕过 OSS CORS 打包下载全套图 ZIP） */
  async downloadAsset(key: string) {
    const clean = String(key || '').replace(/^\/+/, '');
    if (
      !clean.startsWith('images/xhs-ops/') ||
      clean.includes('..') ||
      clean.includes('\\')
    ) {
      throw R.error('非法图片路径');
    }
    const item = await this.ossService.getImageBuffer(clean);
    if (!item) throw R.error('图片不存在');
    return item;
  }

  /** 供本机 Codex CLI 运行器拉取候选选题（待用热帖 + 精选高分大厂面经 + 近期已发标题/风格用于轮换防重） */
  async listCronCandidates(limit = 15) {
    const [pendingTopics, unusedInterviews, recentPosts] = await Promise.all([
      this.store.listTopics({ status: 'pending', limit }),
      this.listSiteInterviews({ unusedOnly: true, limit }),
      this.store.listPosts({ limit: 15 }),
    ]);
    return {
      today: beijingDate(),
      pendingTopics,
      unusedInterviews,
      recentPosts: recentPosts.map(p => ({
        id: p.id,
        channel: p.channel,
        style: p.style,
        title: p.title,
        sourceType: p.sourceType,
        sourceKey: p.sourceKey,
        createdAt: p.createdAt,
      })),
    };
  }

  /** 接收本机 Codex CLI（interview-ops-writing + gpt-image-2）产出的高质量成稿并入库 */
  async ingestCodexPost(input: {
    id?: string;
    channel: XhsChannel;
    style?: string;
    title: string;
    altTitles?: string[];
    body: string;
    tags: string[];
    images?: XhsPostImage[];
    slides?: XhsSlide[];
    sourceType?: XhsSourceType;
    sourceKey?: string | null;
    sourceMeta?: Record<string, any> | null;
    topicId?: string;
    publishNote?: string;
  }): Promise<XhsPost> {
    const title = dePangu(String(input.title || '').trim()).slice(0, 60);
    if (!title) throw R.error('标题不能为空');
    const body = dePangu(String(input.body || '').trim());
    if (!body) throw R.error('正文不能为空');
    const images = cleanImages(input.images);
    const channel = normalizeChannel(input.channel);
    const post = await this.store.savePost({
      id: input.id,
      channel,
      status: 'draft',
      style: String(input.style || '').trim(),
      title,
      altTitles: cleanAltTitles(
        Array.isArray(input.altTitles)
          ? input.altTitles.map(t => dePangu(String(t || '')))
          : [],
        title
      ),
      body,
      tags: cleanTags(input.tags),
      images,
      slides: Array.isArray(input.slides) ? input.slides : [],
      sourceType: input.sourceType || (input.topicId ? 'hot_topic' : 'manual'),
      sourceKey: input.sourceKey || input.topicId || null,
      sourceMeta: {
        ...(input.sourceMeta || {}),
        generator: 'codex-cli',
        imageModel: images[0]?.model || 'gpt-image-2',
        cronDay: beijingDate(),
      },
      publishNote: input.publishNote,
    });
    if (input.topicId) {
      await this.store.updateTopic(input.topicId, {
        status: 'used',
        postId: post.id,
      });
    }
    return post;
  }

  async listPosts(query: {
    status?: string;
    channel?: string;
    q?: string;
    limit?: number;
  }) {
    return this.store.listPosts(query);
  }

  async getPost(id: string) {
    if (!id) throw R.error('缺少稿件 ID');
    const post = await this.store.getPost(id);
    if (!post) throw R.error('稿件不存在');
    return post;
  }

  async savePost(input: SavePostInput) {
    if (!String(input.title || '').trim()) throw R.error('标题不能为空');
    return this.store.savePost(input);
  }

  async updatePostStatus(input: {
    id: string;
    status?: XhsPostStatus;
    publishNote?: string;
    delete?: boolean;
  }) {
    if (!input.id) throw R.error('缺少稿件 ID');
    if (input.delete) {
      await this.store.deletePost(input.id);
      return { deleted: true };
    }
    if (!input.status) throw R.error('缺少目标状态');
    const post = await this.store.updatePostStatus(
      input.id,
      input.status,
      input.publishNote
    );
    if (!post) throw R.error('稿件不存在');
    return post;
  }

  async generatePost(
    input: {
      mode: XhsChannel;
      articleKey?: string;
      topicId?: string;
      topicText?: string;
      angleNote?: string;
      cronDay?: string;
    },
    actor: string
  ): Promise<XhsPost> {
    if (input.mode === 'interview') {
      if (!input.articleKey) throw R.error('请选择一篇站内面经');
      const loaded = await this.interviewIndex.load();
      const article = loaded.index.find(a => a.articleKey === input.articleKey);
      if (!article) throw R.error('未找到对应站内面经');

      const fallback = buildFallbackInterviewPost(article);
      const { system, user } = buildInterviewPostPrompt(
        article,
        input.angleNote
      );
      let parsed: Partial<GeneratedDraftPayload> | null = null;
      try {
        const res = await this.aiProxy.completeJson<GeneratedDraftPayload>(
          system,
          user,
          actor,
          'xhs-ops-interview',
          4096
        );
        parsed = res.data;
      } catch {
        // AI 暂时不可用时平滑降级到高质量确定性模板，不阻断运营
      }
      const draft = normalizeGeneratedDraft(parsed, fallback, 'interview');
      return this.store.savePost({
        channel: 'interview',
        status: 'draft',
        title: draft.title,
        altTitles: draft.altTitles,
        body: draft.body,
        tags: draft.tags,
        slides: draft.slides,
        sourceType: 'interview_article',
        sourceKey: article.articleKey,
        sourceMeta: {
          company: article.company,
          articleTitle: article.title,
          questionCount: article.questions.length,
          ...(input.cronDay ? { cronDay: input.cronDay } : {}),
        },
      });
    }

    if (input.mode === 'opinion') {
      let topic: XhsTopic | null = null;
      if (input.topicId) {
        topic = await this.store.getTopic(input.topicId);
        if (!topic) throw R.error('未找到对应热帖选题');
      }
      const topicLike = topic || {
        title:
          String(input.topicText || '')
            .trim()
            .slice(0, 120) || '求职避坑讨论',
        excerpt: String(input.topicText || '')
          .trim()
          .slice(0, 2000),
        heat: 0,
        views: 0,
        comments: 0,
      };
      if (!topicLike.title) throw R.error('请选择一条热帖或输入主题内容');
      const angle = (input.angleNote ?? topic?.angleNote ?? '').trim();
      const fallback = buildFallbackOpinionPost(topicLike, angle);
      const { system, user } = buildOpinionPostPrompt(topicLike, angle);
      let parsed: Partial<GeneratedDraftPayload> | null = null;
      try {
        const res = await this.aiProxy.completeJson<GeneratedDraftPayload>(
          system,
          user,
          actor,
          'xhs-ops-opinion',
          3500
        );
        parsed = res.data;
      } catch {
        // 降级兜底
      }
      const draft = normalizeGeneratedDraft(parsed, fallback, 'opinion');
      const post = await this.store.savePost({
        channel: 'opinion',
        status: 'draft',
        title: draft.title,
        altTitles: draft.altTitles,
        body: draft.body,
        tags: draft.tags,
        slides: draft.slides,
        sourceType: topic ? 'hot_topic' : 'manual',
        sourceKey: topic ? topic.id : null,
        sourceMeta: topic
          ? {
              url: topic.url,
              originTitle: topic.title,
              heat: topic.heat,
              ...(input.cronDay ? { cronDay: input.cronDay } : {}),
            }
          : input.cronDay
          ? { cronDay: input.cronDay }
          : null,
      });
      if (topic) {
        await this.store.updateTopic(topic.id, {
          status: 'used',
          angleNote: angle,
          postId: post.id,
        });
      }
      return post;
    }

    // guide 栏目
    const text = String(input.topicText || '').trim();
    if (!text) throw R.error('请输入干货合集主题或素材要点');
    const fallback = buildFallbackGuidePost(text, input.angleNote);
    const { system, user } = buildGuidePostPrompt(text, input.angleNote);
    let parsed: Partial<GeneratedDraftPayload> | null = null;
    try {
      const res = await this.aiProxy.completeJson<GeneratedDraftPayload>(
        system,
        user,
        actor,
        'xhs-ops-guide',
        3500
      );
      parsed = res.data;
    } catch {
      // 降级兜底
    }
    const draft = normalizeGeneratedDraft(parsed, fallback, 'guide');
    return this.store.savePost({
      channel: 'guide',
      status: 'draft',
      title: draft.title,
      altTitles: draft.altTitles,
      body: draft.body,
      tags: draft.tags,
      slides: draft.slides,
      sourceType: 'manual',
      sourceKey: null,
      sourceMeta: input.cronDay ? { cronDay: input.cronDay } : null,
    });
  }

  async rewritePost(
    input: {
      action: 'titles' | 'de_ai';
      channel: XhsChannel;
      title: string;
      body: string;
      tags?: string[];
      instruction?: string;
    },
    actor: string
  ) {
    const { system, user } = buildRewritePrompt(
      input.action,
      {
        channel: input.channel,
        title: input.title,
        body: input.body,
        tags: input.tags || [],
      },
      input.instruction
    );
    const res = await this.aiProxy.completeJson<any>(
      system,
      user,
      actor,
      `xhs-ops-rewrite-${input.action}`,
      2048
    );
    if (input.action === 'titles') {
      const titles = cleanAltTitles(res.data?.titles, '');
      if (!titles.length) throw R.error('未能生成备选标题，请稍后重试');
      return { titles };
    }
    const body = String(res.data?.body || '').trim();
    if (!body) throw R.error('重写结果为空，请稍后重试');
    return { body };
  }

  /**
   * 每日自动备稿定时任务（北京时间幂等）：
   * 1) 拉取最新牛客热榜并过滤入选题池；
   * 2) 今日若尚无面经草稿，自动挑 1 篇未发的高质量 Agent/研发大厂真题生成多图草稿；
   * 3) 今日若尚无热帖草稿，自动挑 1 条待选最高热度热帖生成多图草稿。
   */
  async runDailyCron(actor = 'xhs-cron') {
    const day = beijingDate();
    const collected = await this.collectHotTopics(20).catch(err => ({
      inserted: 0,
      updated: 0,
      total: 0,
      error: String(err?.message || err),
    }));

    const created: { channel: XhsChannel; postId: string; title: string }[] =
      [];
    const skipped: string[] = [];

    // 1. 每日 1 篇大厂真题
    const hasInterview = await this.store.countCreatedOnBeijingDay(
      day,
      'interview'
    );
    if (hasInterview > 0) {
      skipped.push('interview:already-created-today');
    } else {
      const candidates = await this.listSiteInterviews({
        unusedOnly: true,
        limit: 120,
      });
      // 优先题量在 6-22 之间、含 AI/Agent/大模型 关键词的真题
      const aiPreferred = candidates.filter(
        c =>
          c.questionCount >= 6 &&
          c.questionCount <= 22 &&
          /(agent|ai|大模型|llm|rag|mcp)/i.test(`${c.title} ${c.articleKey}`)
      );
      const picked =
        aiPreferred[0] ||
        candidates.find(c => c.questionCount >= 5 && c.questionCount <= 25) ||
        candidates[0];
      if (picked) {
        const post = await this.generatePost(
          { mode: 'interview', articleKey: picked.articleKey, cronDay: day },
          actor
        );
        created.push({
          channel: 'interview',
          postId: post.id,
          title: post.title,
        });
      } else {
        skipped.push('interview:no-unused-source');
      }
    }

    // 2. 每日 1 篇热帖观点
    const hasOpinion = await this.store.countCreatedOnBeijingDay(
      day,
      'opinion'
    );
    if (hasOpinion > 0) {
      skipped.push('opinion:already-created-today');
    } else {
      const pendingTopics = await this.store.listTopics({
        status: 'pending',
        limit: 20,
      });
      const pickedTopic =
        pendingTopics.find(t => t.excerpt.length >= 60) || pendingTopics[0];
      if (pickedTopic) {
        const post = await this.generatePost(
          { mode: 'opinion', topicId: pickedTopic.id, cronDay: day },
          actor
        );
        created.push({
          channel: 'opinion',
          postId: post.id,
          title: post.title,
        });
      } else {
        skipped.push('opinion:no-pending-topic');
      }
    }

    return {
      day,
      collected: {
        inserted: collected.inserted,
        updated: collected.updated,
        total: collected.total,
      },
      created,
      skipped,
    };
  }
}
