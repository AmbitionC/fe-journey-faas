import { createHash } from 'crypto';
import fetch from 'node-fetch';
import { UpsertTopicInput } from './store';

const NOWCODER_HOT_URL =
  'https://gw-c.nowcoder.com/api/sparta/hot-search/top-hot-pc';
const NOWCODER_DETAIL = {
  discuss: 'https://gw-c.nowcoder.com/api/sparta/detail/content-data/detail/',
  feed: 'https://gw-c.nowcoder.com/api/sparta/detail/moment-data/detail/',
};

/** 排除明显非求职干货的站内活动/广告/空帖关键词 */
const SKIP_TITLE_RE =
  /(颁奖盛典|年度作者|签到活动|抽奖|许愿池|打卡领|广告|内推码汇总|交友|相亲|租房攻略)/;

/** 与 Agent Journey 目标受众（校招/社招研发、AI、面试、简历、offer 选择）强相关的加权词 */
const CAREER_SIGNAL_RE =
  /(面试|面经|实习|秋招|春招|校招|offer|简历|拒信|研发|开发|后端|前端|算法|测开|测试|AI|Agent|大模型|LLM|转正|薪资|谈薪|大厂|双非|985|211|外包|裁员|入职|带教|试用期|代码|项目|八股|跳槽)/i;

interface RawHotItem {
  type: number;
  id: string;
  uuid?: string;
  title?: string;
  hotValueFromDolphin?: number;
}

export function stripHtml(raw: unknown): string {
  return String(raw || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

export function stableSourceId(url: string): string {
  return createHash('sha256').update(url).digest('hex').slice(0, 24);
}

export function resolveNowcoderItemUrl(
  item: RawHotItem
): { url: string; detailUrl: string } | null {
  if (item.type === 0 && /^\d+$/.test(String(item.id || ''))) {
    return {
      url: `https://www.nowcoder.com/discuss/${item.id}`,
      detailUrl: `${NOWCODER_DETAIL.discuss}${item.id}`,
    };
  }
  if (item.uuid && /^[0-9a-f]{32}$/i.test(item.uuid)) {
    return {
      url: `https://www.nowcoder.com/feed/main/detail/${item.uuid}`,
      detailUrl: `${NOWCODER_DETAIL.feed}${item.uuid}`,
    };
  }
  return null;
}

export function isCareerRelevant(title: string, excerpt: string): boolean {
  const t = title.trim();
  if (!t || SKIP_TITLE_RE.test(t)) return false;
  if (excerpt.length < 25 && /^如题/.test(excerpt)) return false;
  return CAREER_SIGNAL_RE.test(`${t}\n${excerpt}`);
}

async function fetchJson(url: string, timeoutMs = 10000): Promise<any> {
  const res = await fetch(url, {
    timeout: timeoutMs,
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      Accept: 'application/json',
    },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** 抓取牛客全站热榜，过滤纯活动/水帖后拉取真实正文摘录与互动数。 */
export async function fetchNowcoderHotTopics(
  limit = 15,
  fetcher: (url: string) => Promise<any> = fetchJson
): Promise<UpsertTopicInput[]> {
  const listRes = await fetcher(NOWCODER_HOT_URL);
  const rawList: RawHotItem[] = listRes?.data?.result || [];
  const fetchedAt = new Date().toISOString();
  const out: UpsertTopicInput[] = [];

  for (const item of rawList.slice(0, Math.min(limit, 30))) {
    const title = String(item.title || '').trim();
    const resolved = resolveNowcoderItemUrl(item);
    if (!title || !resolved || SKIP_TITLE_RE.test(title)) continue;

    let excerpt = '';
    let views = 0;
    let comments = 0;
    let publishedAt: string | null = null;
    try {
      const detail = await fetcher(resolved.detailUrl);
      const data = detail?.data || {};
      excerpt = stripHtml(
        data.content || data.richText || data.summary || ''
      ).slice(0, 1600);
      const freq = data.frequencyData || {};
      views = Number(freq.viewCnt || data.viewCnt || 0) || 0;
      comments = Number(freq.totalCommentCnt || data.commentCnt || 0) || 0;
      const ts = Number(data.createTime || data.createdAt || 0);
      if (ts > 1e12) publishedAt = new Date(ts).toISOString();
    } catch {
      // 详情抓取失败时仍保留标题，不中断整批
    }

    if (!isCareerRelevant(title, excerpt)) continue;

    out.push({
      sourceId: stableSourceId(resolved.url),
      platform: 'nowcoder',
      url: resolved.url,
      title,
      excerpt: excerpt || title,
      heat: Number(item.hotValueFromDolphin || 0) || 0,
      views,
      comments,
      publishedAt,
      fetchedAt,
    });
  }

  return out;
}
