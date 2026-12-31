export type XhsChannel = 'interview' | 'opinion' | 'guide';
export type XhsPostStatus = 'draft' | 'published' | 'archived';
export type XhsTopicStatus = 'pending' | 'used' | 'ignored';
export type XhsSourceType = 'interview_article' | 'hot_topic' | 'manual';

export interface XhsCoverItem {
  badge: string;
  text: string;
}

export interface XhsCoverSlide {
  type: 'cover';
  badge: string;
  meta: string;
  title: string;
  highlight?: string;
  subtitle: string;
  cardLabel: string;
  mode: 'questions' | 'quote' | 'bullets';
  items?: XhsCoverItem[];
  quoteMetaLeft?: string;
  quoteMetaRight?: string;
  quoteText?: string;
  verdictTag?: string;
  verdictText: string;
  verdictRight?: string;
  footerHint: string;
}

export interface XhsQuestionGroup {
  title: string;
  items: { num: string; text: string }[];
}

export interface XhsQuestionsSlide {
  type: 'questions';
  badge: string;
  title: string;
  subtitle?: string;
  groups: XhsQuestionGroup[];
  footerHint?: string;
}

export interface XhsSplitCard {
  kicker: string;
  title: string;
  body: string;
  alert?: boolean;
}

export interface XhsPointCard {
  badge?: string;
  title: string;
  bullets?: string[];
  body?: string;
  tip?: string;
}

export interface XhsPointsSlide {
  type: 'points';
  badge: string;
  title: string;
  subtitle?: string;
  split?: [XhsSplitCard, XhsSplitCard];
  cards: XhsPointCard[];
  bottomTip?: string;
  footerHint?: string;
}

export type XhsSlide = XhsCoverSlide | XhsQuestionsSlide | XhsPointsSlide;

export interface XhsPostImage {
  url: string;
  key?: string;
  caption?: string;
  model?: string;
  width?: number;
  height?: number;
}

export interface XhsTopic {
  id: string;
  sourceId: string;
  platform: string;
  url: string;
  title: string;
  excerpt: string;
  heat: number;
  views: number;
  comments: number;
  publishedAt: string | null;
  fetchedAt: string;
  status: XhsTopicStatus;
  angleNote: string;
  postId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface XhsPost {
  id: string;
  channel: XhsChannel;
  status: XhsPostStatus;
  style: string;
  title: string;
  altTitles: string[];
  body: string;
  tags: string[];
  images: XhsPostImage[];
  slides: XhsSlide[];
  sourceType: XhsSourceType;
  sourceKey: string | null;
  sourceMeta: Record<string, any> | null;
  publishedAt: string | null;
  publishNote: string;
  createdAt: string;
  updatedAt: string;
}

export interface XhsInterviewSummary {
  articleKey: string;
  title: string;
  company: string;
  questionCount: number;
  questions: { index: number; question: string; answer: string; key: string }[];
  usedPostId: string | null;
  usedStatus: XhsPostStatus | null;
}

export function beijingDate(now = Date.now()): string {
  return new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

export function normalizeChannel(v: unknown): XhsChannel {
  if (v === 'interview' || v === 'opinion' || v === 'guide') return v;
  return 'interview';
}

export function normalizePostStatus(v: unknown): XhsPostStatus {
  if (v === 'draft' || v === 'published' || v === 'archived') return v;
  return 'draft';
}

export function normalizeTopicStatus(v: unknown): XhsTopicStatus {
  if (v === 'pending' || v === 'used' || v === 'ignored') return v;
  return 'pending';
}

export function cleanTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const tag = String(item || '')
      .replace(/^#+/, '')
      .replace(/\s+/g, '')
      .trim()
      .slice(0, 24);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length >= 10) break;
  }
  return out;
}

export function cleanAltTitles(raw: unknown, mainTitle = ''): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>([mainTitle.trim()]);
  const out: string[] = [];
  for (const item of raw) {
    const t = String(item || '')
      .replace(/[\r\n]+/g, ' ')
      .trim()
      .slice(0, 32);
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= 6) break;
  }
  return out;
}

/** 去除 AI 常见盘古空格与直角引号，保持真人手打排版（同步自 interview-ops-writing） */
export function dePangu(text: string): string {
  return String(text || '')
    .replace(/([\u4e00-\u9fff])[ \t]+([A-Za-z0-9])/gu, '$1$2')
    .replace(/([A-Za-z0-9])[ \t]+([\u4e00-\u9fff])/gu, '$1$2')
    .replace(/[「」『』]/gu, '')
    .trim();
}

export function cleanImages(raw: unknown): XhsPostImage[] {
  if (!Array.isArray(raw)) return [];
  const out: XhsPostImage[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && /^https?:\/\//i.test(item.trim())) {
      out.push({ url: item.trim() });
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const url = String(rec.url || '').trim();
    if (!/^https?:\/\//i.test(url)) continue;
    out.push({
      url: url.slice(0, 500),
      ...(rec.key ? { key: String(rec.key).slice(0, 240) } : {}),
      ...(rec.caption ? { caption: String(rec.caption).slice(0, 200) } : {}),
      ...(rec.model ? { model: String(rec.model).slice(0, 48) } : {}),
      ...(Number.isFinite(Number(rec.width)) && Number(rec.width) > 0
        ? { width: Math.round(Number(rec.width)) }
        : {}),
      ...(Number.isFinite(Number(rec.height)) && Number(rec.height) > 0
        ? { height: Math.round(Number(rec.height)) }
        : {}),
    });
    if (out.length >= 12) break;
  }
  return out;
}
