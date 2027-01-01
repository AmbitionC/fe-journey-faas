import * as assert from 'assert';
import {
  fetchNowcoderHotTopics,
  isCareerRelevant,
  resolveNowcoderItemUrl,
  stripHtml,
} from '../src/service/xhsOps/collector';
import {
  buildFallbackInterviewPost,
  buildInterviewPostPrompt,
  buildOpinionPostPrompt,
  normalizeGeneratedDraft,
} from '../src/service/xhsOps/prompts';
import { XhsOpsService, scoreInterviewCandidate } from '../src/service/xhsOps';
import { XhsPost, XhsTopic, cleanImages, dePangu } from '../src/service/xhsOps/types';

describe('xhsOps V2', () => {
  describe('collector', () => {
    it('strips html cleanly and filters career-relevant hot posts', () => {
      assert.strictEqual(
        stripHtml('<p>第一行<br/>第二行&nbsp;测试</p>'),
        '第一行\n第二行 测试'
      );
      assert.strictEqual(
        isCareerRelevant('2026牛客年度作者颁奖盛典', '快来投票'),
        false
      );
      assert.strictEqual(isCareerRelevant('租房攻略大全', '北京租房避坑'), false);
      assert.strictEqual(
        isCareerRelevant(
          '27届双非投300+测试实习0回复',
          '自建项目写了Docker部署和pytest 12条用例，求助简历怎么改'
        ),
        true
      );
    });

    it('resolves discuss and feed URLs and fetches filtered hot list', async () => {
      assert.strictEqual(
        resolveNowcoderItemUrl({ type: 0, id: '967074865712734208' })?.url,
        'https://www.nowcoder.com/discuss/967074865712734208'
      );
      assert.strictEqual(
        resolveNowcoderItemUrl({
          type: 8,
          id: 'x',
          uuid: '7fc20773015840ecaca69a01ce390a91',
        })?.url,
        'https://www.nowcoder.com/feed/main/detail/7fc20773015840ecaca69a01ce390a91'
      );

      const mockFetch = async (url: string) => {
        if (url.includes('top-hot-pc')) {
          return {
            data: {
              result: [
                {
                  type: 0,
                  id: '1001',
                  title: '2026牛客年度作者颁奖盛典',
                  hotValueFromDolphin: 9999,
                },
                {
                  type: 8,
                  id: 'x',
                  uuid: '7fc20773015840ecaca69a01ce390a91',
                  title: '27届双非投300+测开实习0回复求改简历',
                  hotValueFromDolphin: 520,
                },
              ],
            },
          };
        }
        return {
          data: {
            content: '<p>自建测试开发项目，pytest 12条用例 + K8s/HPA，投了300+大多未读</p>',
            frequencyData: { viewCnt: 180, totalCommentCnt: 12 },
            createTime: 1798440615000,
          },
        };
      };

      const topics = await fetchNowcoderHotTopics(10, mockFetch);
      assert.strictEqual(topics.length, 1);
      assert.strictEqual(topics[0].title, '27届双非投300+测开实习0回复求改简历');
      assert.strictEqual(topics[0].heat, 520);
      assert.strictEqual(topics[0].views, 180);
      assert.strictEqual(topics[0].comments, 12);
      assert.ok(topics[0].excerpt.includes('pytest 12条用例'));
    });
  });

  describe('prompts & fallback', () => {
    const sampleArticle = {
      articleKey: 'alibaba-ai-41',
      title: '阿里国际大模型应用开发一面',
      company: '阿里国际',
      questions: [
        { key: 'a', question: '复杂场景下 MCP 协议应该怎么设计？', answer: '先固定协议版本和输入输出 Schema。' },
        { key: 'b', question: 'Skill、MCP、Tools 有什么区别？', answer: 'Tools 是动作，MCP 是协议，Skill 是做法包。' },
        { key: 'c', question: '手撕：字母异位词分组', answer: '哈希表按排序签名分组。' },
      ],
    };

    it('builds anti-AI editorial prompts and deterministic fallback preserving all questions', () => {
      const p = buildInterviewPostPrompt(sampleArticle);
      assert.ok(p.system.includes('interview-ops-writing'));
      assert.ok(p.user.includes('阿里国际大模型应用开发一面'));
      assert.strictEqual(dePangu('淘天 18 问「RAG 混合检索」'), '淘天18问RAG混合检索');
      assert.strictEqual(
        cleanImages([{ url: 'https://example.com/a.png', model: 'gpt-image-2' }, { url: 'invalid' }]).length,
        1
      );
      assert.ok(
        scoreInterviewCandidate({
          articleKey: 'alibaba-ai-40',
          title: '淘天Agent开发面经',
          company: '淘天',
          questions: Array.from({ length: 12 }, (_, i) => ({ question: `Kafka与Agent追问${i}` })),
        }) >
          scoreInterviewCandidate({
            articleKey: 'small-ops-1',
            title: '小厂运维实习',
            company: '某小厂',
            questions: [
              { question: '你是哪边人老家在哪里？' },
              { question: '为什么来杭州？' },
              { question: '能实习多久？' },
              { question: '最快到岗时间？' },
              { question: '自我介绍' },
            ],
          })
      );

      const fallback = buildFallbackInterviewPost(sampleArticle);
      assert.ok(fallback.slides.length >= 2);
      assert.strictEqual(fallback.slides[0].type, 'cover');
      assert.ok(fallback.body.includes('1. 复杂场景下 MCP 协议应该怎么设计？'));
      assert.ok(fallback.body.includes('3. 手撕：字母异位词分组'));

      const normalized = normalizeGeneratedDraft(null, fallback, 'interview');
      assert.strictEqual(normalized.title, fallback.title);

      const op = buildOpinionPostPrompt({
        title: '投300份实习0回复',
        excerpt: 'pytest 12条用例 + K8s/HPA',
        heat: 141,
        views: 100,
        comments: 4,
      });
      assert.ok(op.user.includes('pytest 12条用例'));

      // Verify schema normalization of LLM variant keys (label/no/split.{left,right}/placeholder cleanup)
      const normalizedVariants = normalizeGeneratedDraft(
        {
          title: '实测规范化',
          body: '正文内容',
          slides: [
            {
              type: 'cover',
              badge: '求职实话',
              meta: '实习',
              title: '主标题',
              subtitle: '副标题',
              cardLabel: '摘录',
              mode: 'quote',
              quoteText: '交活就[黑框圈出]冷嘲热讽',
              verdictText: '先看标准',
              footerHint: '右滑',
            },
            {
              type: 'questions',
              badge: '题单',
              title: '原序',
              groups: [
                {
                  label: '上线追问',
                  items: [{ no: '04', text: '上线了吗？' }],
                } as any,
              ],
            },
            {
              type: 'points',
              badge: '拆解',
              title: '对比',
              split: {
                left: { label: '严格管理', text: '给标准' },
                right: { label: '针对霸凌', text: '卡信息', alert: true },
              } as any,
              cards: [],
            },
          ],
        },
        fallback,
        'opinion'
      );
      assert.strictEqual((normalizedVariants.slides[0] as any).quoteText, '交活就冷嘲热讽');
      assert.strictEqual((normalizedVariants.slides[1] as any).groups[0].title, '上线追问');
      assert.strictEqual((normalizedVariants.slides[1] as any).groups[0].items[0].num, '04');
      assert.ok(Array.isArray((normalizedVariants.slides[2] as any).split));
      assert.strictEqual((normalizedVariants.slides[2] as any).split[0].title, '严格管理');
      assert.strictEqual((normalizedVariants.slides[2] as any).split[1].alert, true);
    });
  });

  describe('service orchestration', () => {
    it('generates interview & opinion posts and marks topic used', async () => {
      const topics = new Map<string, XhsTopic>();
      const posts = new Map<string, XhsPost>();
      let seq = 1;

      const t1: XhsTopic = {
        id: 'topic-1',
        sourceId: 'src-1',
        platform: 'nowcoder',
        url: 'https://www.nowcoder.com/feed/main/detail/7fc20773015840ecaca69a01ce390a91',
        title: '27届投300+实习0回复',
        excerpt: '自建项目写了pytest 12条用例 + K8s/HPA，投了300+几乎没回复。',
        heat: 200,
        views: 150,
        comments: 9,
        publishedAt: null,
        fetchedAt: new Date().toISOString(),
        status: 'pending',
        angleNote: '12条用例撑不起K8s',
        postId: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      topics.set(t1.id, t1);

      const svc = new XhsOpsService();
      svc.store = {
        getTopic: async (id: string) => topics.get(id) || null,
        updateTopic: async (id: string, patch: any) => {
          const cur = topics.get(id);
          if (!cur) return null;
          const next = { ...cur, ...patch };
          topics.set(id, next);
          return next;
        },
        savePost: async (input: any) => {
          const id = input.id || `post-${seq++}`;
          const row: XhsPost = {
            id,
            channel: input.channel,
            status: input.status || 'draft',
            style: input.style || '',
            title: input.title,
            altTitles: input.altTitles || [],
            body: input.body,
            tags: input.tags || [],
            images: input.images || [],
            slides: input.slides || [],
            sourceType: input.sourceType || 'manual',
            sourceKey: input.sourceKey || null,
            sourceMeta: input.sourceMeta || null,
            publishedAt: null,
            publishNote: '',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
          posts.set(id, row);
          return row;
        },
        usedInterviewKeys: async () => new Map(),
      } as any;

      svc.interviewIndex = {
        load: async () => ({
          version: '1',
          at: Date.now(),
          index: [
            {
              articleKey: 'alibaba-ai-41',
              title: '阿里国际大模型应用开发一面',
              company: '阿里国际',
              questions: [
                { key: 'mcp', question: '复杂场景下 MCP 协议应该怎么设计？', answer: '定义稳定 Schema 与隔离超时。' },
                { key: 'skill', question: 'Skill 该如何做评测？', answer: '测触发准确率、任务完成率和代价。' },
              ],
            },
          ],
          knowledge: new Map(),
          careerKeys: new Set(),
        }),
      } as any;

      svc.aiProxy = {
        completeJson: async () => ({
          data: {
            title: '投300份实习0回复，先删这堆词',
            altTitles: ['12条用例配K8s，难怪已读不回'],
            body: '刷到一条27届同学的求助，扫完项目行一眼就懂了。',
            tags: ['27届实习', '简历修改', '测试开发'],
            slides: [
              {
                type: 'cover',
                badge: '求职实话 · 简历避坑',
                meta: '27 届实习',
                title: '投300份实习0回复\n先删掉这堆词',
                highlight: '先删掉',
                subtitle: '扫完项目行一眼就懂了',
                cardLabel: '原帖摘录',
                mode: 'quote',
                quoteText: 'pytest 12条用例 + ~~K8s/HPA~~',
                verdictText: '12条用例撑不起豪华栈',
                footerHint: '右滑看改法 →',
              },
              {
                type: 'points',
                badge: '求职实话 · 简历避坑',
                title: '怎么改才像真干过',
                cards: [{ badge: '01', title: '删掉虚词', body: '只留扛得住三层追问的技术栈。' }],
              },
            ],
          },
          raw: '{}',
        }),
      } as any;

      const opinionPost = await svc.generatePost(
        { mode: 'opinion', topicId: 'topic-1' },
        'admin-1'
      );
      assert.strictEqual(opinionPost.channel, 'opinion');
      assert.strictEqual(opinionPost.slides.length, 2);
      assert.strictEqual(topics.get('topic-1')?.status, 'used');
      assert.strictEqual(topics.get('topic-1')?.postId, opinionPost.id);

      // Even if AI throws, interview generation degrades gracefully to clean fallback
      svc.aiProxy = {
        completeJson: async () => {
          throw new Error('upstream timeout');
        },
      } as any;
      const interviewPost = await svc.generatePost(
        { mode: 'interview', articleKey: 'alibaba-ai-41' },
        'admin-1'
      );
      assert.strictEqual(interviewPost.channel, 'interview');
      assert.strictEqual(interviewPost.sourceKey, 'alibaba-ai-41');
      assert.ok(interviewPost.body.includes('复杂场景下 MCP 协议应该怎么设计？'));
    });

    it('issues, verifies, and rotates SHA-256 scoped runner tokens', async () => {
      const { XhsOpsStore } = require('../src/service/xhsOps/store');
      const store = new XhsOpsStore();
      const rows: any[] = [];
      store.schemaReady = Promise.resolve();
      store.q = async (sql: string, params: any[] = []) => {
        if (sql.startsWith('UPDATE xhs_ops_runner_token SET revoked = 1')) {
          rows.forEach((r) => {
            r.revoked = 1;
          });
          return [];
        }
        if (sql.startsWith('INSERT INTO xhs_ops_runner_token')) {
          rows.push({
            id: params[0],
            token_hash: params[1],
            label: params[2],
            revoked: 0,
            last_used_at: null,
            created_at: new Date(),
          });
          return [];
        }
        if (sql.includes('WHERE token_hash = ? AND revoked = 0')) {
          return rows.filter((r) => r.token_hash === params[0] && r.revoked === 0);
        }
        if (sql.startsWith('UPDATE xhs_ops_runner_token SET last_used_at')) {
          const hit = rows.find((r) => r.id === params[1]);
          if (hit) hit.last_used_at = params[0];
          return [];
        }
        if (sql.includes('SELECT last_used_at, created_at FROM xhs_ops_runner_token')) {
          return rows.filter((r) => r.revoked === 0);
        }
        return [];
      };

      const s0 = await store.runnerTokenStatus();
      assert.strictEqual(s0.configured, false);

      const first = await store.issueRunnerToken('mac-1');
      assert.ok(first.token.startsWith('xrt_'));
      assert.strictEqual(await store.verifyRunnerToken(first.token), true);
      assert.strictEqual(await store.verifyRunnerToken('xrt_wrong_token_value_123456'), false);
      assert.strictEqual(await store.verifyRunnerToken('bad'), false);

      const s1 = await store.runnerTokenStatus();
      assert.strictEqual(s1.configured, true);
      assert.strictEqual(s1.activeCount, 1);
      assert.ok(s1.lastUsedAt);

      // Re-issuing revokes the previous token immediately
      const second = await store.issueRunnerToken('mac-2');
      assert.strictEqual(await store.verifyRunnerToken(first.token), false);
      assert.strictEqual(await store.verifyRunnerToken(second.token), true);
    });
  });
});
