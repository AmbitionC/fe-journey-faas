import { ArticleQuestions } from '../../common/interviewTopics';
import {
  XhsChannel,
  XhsCoverSlide,
  XhsPointsSlide,
  XhsPost,
  XhsQuestionsSlide,
  XhsSlide,
  XhsTopic,
  cleanAltTitles,
  cleanTags,
  dePangu,
} from './types';

const OPS_PERSONA_SYSTEM = `你是 Agent Journey 小红书账号的主编，严格遵循跨平台共用写作内核 interview-ops-writing。

【人设与排版铁律】
- 真实信息密度优先，说话像懂一线研发的同行，克制、实在、有判断，不端着、不说教。
- 彻底告别读书报告式开场：严禁写“刚拆完…”“刚整理完…”“刷到一条求助…”“整理这套题的时候挺意外的”“看完这场面经我有点感慨”。
- 严禁编造个人亲历（绝不写“我昨天面了字节”“面试官把我问懵了”“拿到OC”），严禁法务免责腔（“整理自候选人自述”“发帖人称…”）。
- 严禁教辅导师腔与模板话术（“右滑图2拆了…”“这块主要看…”“容易答偏的地方在于…”“建议直接拿去刷”“评论区聊聊”“先码住备用”“想问问正在…的朋友 😂”）。
- 严禁押韵金句与对仗套话（“真正该问的不是A，而是B”“A和B是两件事”“风向变了”“给标准的是带人…”）。
- 排版像真人手打：中英文和数字之间不刻意加盘古空格，不用「」『』直角引号，不用 Markdown 符号（#、**、-），段落间空一行。
- 标签必须精准垂类（如 #淘天面经 #Agent开发 #RAG面试 #Kafka面试），禁止只贴 #秋招 #求职 #职场 大水标签，标题禁止使用「干货/速看/收藏/统计/汇总/避坑指南」。

只输出合法 JSON，不要输出任何额外说明或 Markdown 围栏之外的废话。`;

export interface GeneratedDraftPayload {
  title: string;
  altTitles: string[];
  body: string;
  tags: string[];
  slides: XhsSlide[];
}

export function buildInterviewPostPrompt(
  article: ArticleQuestions,
  angleNote?: string
): { system: string; user: string } {
  const qLines = article.questions
    .map((q, i) => {
      const ans = q.answer ? `\n   [参考思路] ${q.answer.slice(0, 180)}` : '';
      return `${i + 1}. ${q.question}${ans}`;
    })
    .join('\n');

  const user = `请基于以下真实面经，生成一篇小红书「大厂真题拆解（蓝标）」多图图文草稿。

【真实素材】
公司：${article.company}
标题：${article.title}
总题数：${article.questions.length} 题
${angleNote ? `运营指定切入角度：${angleNote}\n` : ''}
完整原序题单：
${qLines}

【严格要求】
1. 标题 <= 20 字，突出本场最抓人的真实考点或反差（不要写"看完我有点感慨"），再给 3 个不同切入角的 altTitles（均 <= 20 字）。
2. 正文：
   - 开头 3 句自然口语：交代场次 + 本场最狠的追问或反差（不冒充亲历，不写"整理自候选人自述"）；
   - 一句引导看图 2–${article.questions.length > 16 ? 5 : 4}；
   - 保留简洁完整的 1..${
     article.questions.length
   } 原序题单（方便小红书搜索流量，严禁删题、改序、编题）；
   - 末尾可附 1 句自然贴题的讨论问题。
3. slides 数组（3–5 张，3:4 竖版卡片）：
   - 第 1 张 type="cover", mode="questions"：
     - badge: "大厂真题拆解 · ${article.company}"
     - meta: "${article.questions.length} 问原序"
     - title: 封面超大主标题（10-16字，可用 \\n 分两行）
     - highlight: title 中要蓝底高亮的 3-6 字核心词
     - subtitle: 一行精简副标题（<=26字）
     - cardLabel: "本场最值得练的 3 组连环追问"
     - items: 从原题挑 3 道最有含金量的题 [{ "badge": "Q05", "text": "..." }]（每条<=24字）
     - verdictTag: 末条黑底反差/手撕徽章（如 "Q16" 或 "重点"）
     - verdictText: 一句反差/手撕亮点（<=18字）
     - verdictRight: 3-6字短评（如 "画风突然温和" 或 "必考深水区"）
     - footerHint: "右滑看全 ${article.questions.length} 题 + 2 题拆解 →"
   - 中间 1–3 张 type="questions"：按 1..${
     article.questions.length
   } **完整原序**拆分（每张最多 8 题，按主题拆成 2 个 groups，字段严格用 { "title": "分组标题", "items": [{ "num": "01", "text": "..." }] }，保留连续原题号 "01".."${String(
    article.questions.length
  ).padStart(2, '0')}"，核心追问词用 ==高亮==）。
   - 最后 1 张 type="points"：
     - badge: "备面参考思路（非原帖答法）"
     - title: "最容易答飘的两道题，怎么接？"
     - subtitle: "别背八股定义，直接按工程边界和验收口径讲"
     - cards: 2 张卡，每张 { "badge": "Qxx", "title": "...", "bullets": ["**粗体点**：解释...", ...](3条), "tip": "加分点/避坑：..." }
     - footerHint: 一句简短互动提示

请返回 JSON：
{
  "title": "...",
  "altTitles": ["...", "...", "..."],
  "body": "...",
  "tags": ["...", "...", "...", "...", "..."],
  "slides": [ ... ]
}`;

  return { system: OPS_PERSONA_SYSTEM, user };
}

export function buildOpinionPostPrompt(
  topic: Pick<XhsTopic, 'title' | 'excerpt' | 'heat' | 'views' | 'comments'>,
  angleNote?: string
): { system: string; user: string } {
  const user = `请基于以下真实牛客热帖/求助帖，生成一篇小红书「求职实话 / 热帖拆解（红标）」多图图文草稿。

【真实素材】
原帖标题：${topic.title}
互动参考：热度 ${topic.heat}，浏览 ${topic.views}，评论 ${topic.comments}
原帖内容：
${topic.excerpt}
${angleNote ? `\n运营指定切入观点：${angleNote}` : ''}

【严格要求】
1. 标题 <= 20 字，直击痛点/反差/具体动作（不要泛泛提问），再给 3 个不同角度的 altTitles（均 <= 20 字）。
2. 正文 180–300 字：
   - 开头 2 句自然引出真实处境（不写日期、不写“有人在牛客发帖说”、不冒充亲历）；
   - 中间直接指出最有诊断价值的 1 个真实细节与内行判断；
   - 引导右滑看图 2–3 的具体拆解和实操改法（不要把图里的内容全抄一遍）；
   - 结尾 1 句容易接话的实在问题，绝不写鸡汤反问升华。
3. slides 数组（固定 3 张）：
   - 第 1 张 type="cover", mode="quote"：
     - badge: "求职实话 · 避坑拆解"（按主题微调后4字）
     - meta: 短场景标签（如 "27 届实习" / "Offer 选择" / "AI 求职"）
     - title: 封面主标题（12-18字，用 \\n 分两行）
     - highlight: title 中要红底高亮的 2-5 字核心词
     - subtitle: 一行短副标题（<=26字）
     - cardLabel: "原帖关键细节 · 内行 10 秒视角"
     - quoteMetaLeft / quoteMetaRight: 如 "原帖场景摘录" / "真实痛点"
     - quoteText: 从原帖提炼 1–2 行最扎心的真实细节；可用 [要框出的2-6字原词] 加黑框、用 ~~要划掉的错误做法~~ 加红笔删除线制造反差（绝对禁止把“黑框圈出”“红笔划掉”这几个提示字写进正文！）
     - verdictTag: "一线研发 / 面试官的直白反应"
     - verdictText: 一针见血的一句判断（<=42字）
     - footerHint: "右滑看 3 步实在改法 →"
   - 第 2 张 type="points"：
     - badge: 同上
     - title: 先拆清最核心的误区或两笔账（<=16字）
     - subtitle: 一句大白话说明（<=26字）
     - split: 必须是长度为 2 的数组 [ { "kicker": "表面现象", "title": "简短标题", "body": "2句以内对比说明" }, { "kicker": "真实卡点", "title": "简短标题", "body": "2句以内对比说明", "alert": true } ]
     - cards: 1 张重点拆解卡（3 条 bullets + 1 条 tip）
     - footerHint: "下一页：具体怎么改？ →"
   - 第 3 张 type="points"：
     - badge: 同上
     - title: 给出 3 步真正能落地的操作（<=16字）
     - subtitle: 一句务实说明
     - cards: 3 张步骤卡（badge 为 "01" / "02" / "03"，每张 title + 2句以内实在 body）
     - bottomTip: 一句收尾实在话（绝不鸡汤）
     - footerHint: 一句简短互动提示

请返回 JSON：
{
  "title": "...",
  "altTitles": ["...", "...", "..."],
  "body": "...",
  "tags": ["...", "...", "...", "...", "..."],
  "slides": [ ... ]
}`;

  return { system: OPS_PERSONA_SYSTEM, user };
}

export function buildGuidePostPrompt(
  topicText: string,
  angleNote?: string
): { system: string; user: string } {
  const user = `请基于以下主题，生成一篇小红书「考点速通 / 避坑合集（绿标）」多图图文草稿。

【主题素材】
${topicText}
${angleNote ? `\n补充方向：${angleNote}` : ''}

【要求】
1. 标题 <= 20 字，明确具体干货收益，附 3 个 altTitles。
2. 正文 150–260 字，干脆利落说清适合谁看、解决什么痛点，可极轻提一句「完整真题和练习都在 Agent Journey」，绝不硬广。
3. slides 数组（3–4 张）：
   - 第 1 张 type="cover", mode="bullets"（3 条核心亮点 + 黑底结论条）
   - 后 2–3 张 type="points"（每页讲透 2–3 个可执行检查项/反例，配实用 tip）。

请返回 JSON：{ "title", "altTitles", "body", "tags", "slides" }`;

  return { system: OPS_PERSONA_SYSTEM, user };
}

export function buildRewritePrompt(
  action: 'titles' | 'de_ai',
  post: Pick<XhsPost, 'channel' | 'title' | 'body' | 'tags'>,
  instruction?: string
): { system: string; user: string } {
  if (action === 'titles') {
    return {
      system: OPS_PERSONA_SYSTEM,
      user: `请为下面这篇小红书${
        post.channel === 'interview' ? '大厂真题' : '求职观点'
      }笔记，重写 5 个更有点击欲、但不标题党不造假的备选标题（每条严格 <= 20 字，切入角度互不重复）。
原标题：${post.title}
正文摘录：
${post.body.slice(0, 800)}
${instruction ? `额外要求：${instruction}` : ''}

返回 JSON：{ "titles": ["...", "...", "...", "...", "..."] }`,
    };
  }
  return {
    system: OPS_PERSONA_SYSTEM,
    user: `请把下面这篇小红书正文彻底“去 AI 味”重写一遍：
- 保留全部真实事实、题号和原序题目（如果有题单，1..N 一题不落）；
- 干掉所有法务免责腔、“不是A而是B”对仗句、鸡汤反问结尾和书面套话；
- 改成懂技术、说话实在的垂类运营编辑口吻，节奏更利落。
${instruction ? `额外要求：${instruction}\n` : ''}
原标题：${post.title}
原正文：
${post.body}

返回 JSON：{ "body": "..." }`,
  };
}

/** 兜底与规范化：保证任何情况下（含模型超时/返回异常）都能生成合法可渲染的多图卡片，且面经原题不丢题。 */
export function buildFallbackInterviewPost(
  article: ArticleQuestions
): GeneratedDraftPayload {
  const n = article.questions.length;
  const title = `${article.company}一面：${n}道真题原序拆解`.slice(0, 20);
  const pickIdx = [
    Math.min(2, n - 1),
    Math.min(Math.floor(n / 2), n - 1),
    Math.max(0, n - 2),
  ].filter((v, idx, arr) => v >= 0 && arr.indexOf(v) === idx);

  const cover: XhsCoverSlide = {
    type: 'cover',
    badge: `大厂真题拆解 · ${article.company}`,
    meta: `${n} 问原序`,
    title: `${article.company}真实一面\n${n} 道原题连环追问`,
    highlight: `${n} 道原题`,
    subtitle: `${article.title.slice(0, 26)}`,
    cardLabel: '本场最值得练的 3 组追问',
    mode: 'questions',
    items: pickIdx.map(i => ({
      badge: `Q${String(i + 1).padStart(2, '0')}`,
      text: article.questions[i].question.slice(0, 28),
    })),
    verdictTag: `Q${String(n).padStart(2, '0')}`,
    verdictText: (article.questions[n - 1]?.question || '完整原序题单').slice(
      0,
      22
    ),
    verdictRight: '原序完整保留',
    footerHint: `右滑看全 ${n} 题 + 拆解 →`,
  };

  const slides: XhsSlide[] = [cover];
  const perSlide = 8;
  for (let start = 0; start < n; start += perSlide) {
    const chunk = article.questions.slice(start, start + perSlide);
    const end = start + chunk.length;
    const mid = Math.ceil(chunk.length / 2);
    const qSlide: XhsQuestionsSlide = {
      type: 'questions',
      badge: `${article.company} · 真实面经`,
      title: `原序题单（${String(start + 1).padStart(2, '0')} – ${String(
        end
      ).padStart(2, '0')}）`,
      subtitle: '按真实面经顺序保留，备面直接刷',
      groups: [
        {
          title: `追问片段 ${String(start + 1).padStart(2, '0')}–${String(
            start + mid
          ).padStart(2, '0')}`,
          items: chunk.slice(0, mid).map((q, idx) => ({
            num: String(start + idx + 1).padStart(2, '0'),
            text: q.question,
          })),
        },
        ...(chunk.length > mid
          ? [
              {
                title: `追问片段 ${String(start + mid + 1).padStart(
                  2,
                  '0'
                )}–${String(end).padStart(2, '0')}`,
                items: chunk.slice(mid).map((q, idx) => ({
                  num: String(start + mid + idx + 1).padStart(2, '0'),
                  text: q.question,
                })),
              },
            ]
          : []),
      ],
      footerHint:
        end < n ? `下一页：${end + 1} – ${n} 题 →` : '下一页：硬核题拆解 →',
    };
    slides.push(qSlide);
  }

  const withAns = article.questions
    .map((q, i) => ({ ...q, num: i + 1 }))
    .filter(q => q.answer && q.answer.length > 20)
    .slice(0, 2);

  if (withAns.length) {
    const dive: XhsPointsSlide = {
      type: 'points',
      badge: '备面参考思路（非原帖答法）',
      title: '最容易答飘的题，怎么接？',
      subtitle: '直接按工程边界和验收口径讲，别光背定义',
      cards: withAns.map(q => ({
        badge: `Q${String(q.num).padStart(2, '0')}`,
        title: q.question.slice(0, 34),
        body: q.answer.slice(0, 150),
      })),
      footerHint: '评论区聊聊你最近面过哪些深水题',
    };
    slides.push(dive);
  }

  const body = [
    `刚整理完这场${article.title}，一共 ${n} 问，问得挺细。`,
    '完整原序题单和重点拆解都排在后面几张图里了，备面直接存。',
    '',
    '完整题单（按原序方便搜）：',
    ...article.questions.map((q, i) => `${i + 1}. ${q.question}`),
  ].join('\n');

  return {
    title,
    altTitles: [
      `${article.company}一面：连追${n}道硬核真题`.slice(0, 20),
      `刚扒的${article.company}真题：这几问太细了`.slice(0, 20),
    ],
    body,
    tags: cleanTags([
      `${article.company}面经`,
      'Agent面试',
      '大模型应用开发',
      '程序员面试',
      'AI求职',
    ]),
    slides,
  };
}

function stripPromptPlaceholders(text: string): string {
  return String(text || '')
    .replace(/\[(?:黑框圈出|红笔划掉|高亮)\]/g, '')
    .replace(/~~(?:红笔划掉|删除线)~~/g, '')
    .replace(/==(?:高亮|重点词)==/g, '')
    .trim();
}

function normalizeSplitField(
  rawSplit: any
): XhsPointsSlide['split'] | undefined {
  const toCard = (item: any, fallbackKicker: string, defaultAlert = false) => {
    if (!item || typeof item !== 'object') return null;
    const title = String(item.title || item.label || '').trim();
    const body = String(item.body || item.text || '').trim();
    if (!title && !body) return null;
    const kicker = String(item.kicker || fallbackKicker).trim();
    return {
      kicker,
      title: title || kicker,
      body,
      ...(item.alert ?? defaultAlert ? { alert: true } : {}),
    };
  };
  if (Array.isArray(rawSplit) && rawSplit.length >= 2) {
    const a = toCard(rawSplit[0], '常见做法', false);
    const b = toCard(rawSplit[1], '真实情况', true);
    if (a && b) return [a, b];
  } else if (rawSplit && typeof rawSplit === 'object') {
    const a = toCard(rawSplit.left, '对比视角 A', false);
    const b = toCard(rawSplit.right, '重点警惕', true);
    if (a && b) return [a, b];
  }
  return undefined;
}

function normalizeSlide(rawSlide: any): XhsSlide | null {
  if (!rawSlide || typeof rawSlide !== 'object') return null;
  if (rawSlide.type === 'cover') {
    return {
      ...rawSlide,
      type: 'cover',
      quoteText: rawSlide.quoteText
        ? stripPromptPlaceholders(rawSlide.quoteText)
        : rawSlide.quoteText,
      verdictText: stripPromptPlaceholders(rawSlide.verdictText || ''),
    } as XhsCoverSlide;
  }
  if (rawSlide.type === 'questions') {
    const groups = Array.isArray(rawSlide.groups)
      ? rawSlide.groups.map((g: any) => ({
          title: String(g?.title || g?.label || '真题清单').trim(),
          items: Array.isArray(g?.items)
            ? g.items.map((it: any, idx: number) => ({
                num: String(
                  it?.num || it?.no || String(idx + 1).padStart(2, '0')
                ).trim(),
                text: String(it?.text || '').trim(),
              }))
            : [],
        }))
      : [];
    return {
      ...rawSlide,
      type: 'questions',
      groups,
    } as XhsQuestionsSlide;
  }
  if (rawSlide.type === 'points') {
    const split = normalizeSplitField(rawSlide.split);
    const slide: XhsPointsSlide = {
      ...rawSlide,
      type: 'points',
      cards: Array.isArray(rawSlide.cards) ? rawSlide.cards : [],
    };
    if (split) {
      slide.split = split;
    } else {
      delete slide.split;
    }
    return slide;
  }
  return null;
}

export function normalizeGeneratedDraft(
  raw: Partial<GeneratedDraftPayload> | null,
  fallback: GeneratedDraftPayload,
  channel: XhsChannel
): GeneratedDraftPayload {
  if (!raw || typeof raw !== 'object') return fallback;
  const title = dePangu(
    String(raw.title || fallback.title)
      .replace(/[\r\n]+/g, ' ')
      .trim()
  ).slice(0, 40);
  const body = dePangu(String(raw.body || fallback.body).trim());
  const tags = cleanTags(raw.tags);
  const altTitles = cleanAltTitles(
    Array.isArray(raw.altTitles)
      ? raw.altTitles.map(t => dePangu(String(t || '')))
      : [],
    title
  );
  const validSlides = Array.isArray(raw.slides)
    ? raw.slides
        .map(s => normalizeSlide(s))
        .filter((s): s is XhsSlide => s !== null)
    : [];
  return {
    title: title || fallback.title,
    altTitles: altTitles.length ? altTitles : fallback.altTitles,
    body: body || fallback.body,
    tags: tags.length
      ? tags
      : channel === 'interview'
      ? fallback.tags
      : ['求职避坑', '校招求职', '简历修改', '程序员求职', '实习面试'],
    slides: validSlides.length >= 2 ? validSlides : fallback.slides,
  };
}
