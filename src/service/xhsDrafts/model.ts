import { createHash } from 'crypto';
import { maskPhone } from '../annotation/admin';
import type { Edition } from './edition';

export type Channel = 'interview' | 'traffic';
export type Scope = { day: string; channel: Channel; slot: number };
export type Source = { articleKey: string; title: string; question: string };
export type Evidence = {
  kind: 'public-post' | 'observation';
  url?: string;
  note: string;
};
export const MAX_SOURCES = 50;
export type Copy = {
  title: string;
  body: string;
  tags: string[];
  sources: Source[];
  completeArticle?: string;
  evidence?: Evidence;
  edition?: Edition;
  expected: number;
};
export type ImageRef = {
  id: string;
  original: string;
  digest: string;
  format: 'png' | 'jpeg';
  size: number;
  width: number;
  height: number;
};
export type Taste = 'good' | 'bad';
export type TasteFeedback = {
  taste: Taste | null;
  fingerprint: string;
  at: string;
  actor: string;
  reason?: string;
};
export type TopicCandidate = {
  id: string;
  title: string;
  conflict: string;
  url: string;
  observedAt: string;
  heat: string;
  supportingUrl?: string;
  tasteFeedback?: TasteFeedback;
};
export type Snapshot = Copy & {
  tasteFeedback?: TasteFeedback;
  tasteEvent?: { target: 'draft' | 'topic'; fingerprint: string; taste: Taste | null; topicId?: string; reason?: string };
  topicCandidates?: TopicCandidate[];
  folder: string;
  images: ImageRef[];
  plan?: { fingerprint: string; hashes: string[] };
  manual: boolean;
  failure?: Failure;
  reviewed?: { at: string; actor: string; note: string };
  publishedAt?: string;
  verifiedAt?: string;
};
export type Action =
  | 'save'
  | 'daily'
  | 'upload'
  | 'review'
  | 'published'
  | 'failed'
  | 'reopen'
  | 'verified'
  | 'feedback'
  | 'setTopics'
  | 'topicFeedback';
export type RecordRow = Scope & {
  revision: number;
  at: string;
  actor: string;
  action: Action;
  snapshot: Snapshot;
};

export const failureLabels = {
  source: '稿件来源未核实',
  copy: '文案生成失败',
  image: '配图未生成或文件校验失败',
  processing: '配图处理暂不可用，可稍后重试',
  storage: '私有图片写入或读取失败',
  write: '草稿写入失败',
};
export type Failure = keyof typeof failureLabels;
export class DraftError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}
export const stale = () =>
  new DraftError('稿件已更新，请重新载入后核对。本次没有覆盖。', 409);
export const sha = (bytes: Buffer | string) =>
  createHash('sha256').update(bytes).digest('hex');
export const MAX_IMAGES = 18;

export function dayKey(day: any): string {
  if (
    typeof day !== 'string' ||
    !/^20\d\d-\d\d-\d\d$/.test(day) ||
    !Number.isFinite(Date.parse(day)) ||
    new Date(day).toISOString().slice(0, 10) !== day
  )
    throw new DraftError('日期须为有效的 YYYY-MM-DD');
  return day;
}

export function channelKey(channel: any): Channel {
  if (channel !== 'interview' && channel !== 'traffic')
    throw new DraftError('栏目应为面经或流量帖');
  return channel;
}

export function scopeOf(input: any): Scope {
  const slot = input?.slot ?? 1;
  if (
    !['number', 'string'].includes(typeof slot) ||
    !/^[1-9]\d?$/.test(String(slot))
  )
    throw new DraftError('篇序应为 1 至 99');
  return {
    day: dayKey(input?.day),
    channel: channelKey(input?.channel),
    slot: Number(slot),
  };
}

export function field(value: any, max: number, label: string) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > max * 2 ||
    Array.from(value.trim()).length > max ||
    Array.from(value).some(c => c < ' ' && !'\t\n\r'.includes(c))
  )
    throw new DraftError(`${label}需填写，最多 ${max} 字`);
  return value.trim();
}

export function evidenceOf(
  input: any,
  channel: Channel,
  manual: boolean
): Evidence | undefined {
  if (input == null) return undefined;
  if (!manual || channel !== 'traffic')
    throw new DraftError('私人观察依据仅用于人工流量帖');
  const note = field(input.note, 500, '人工核对记录');
  if (input.kind === 'observation' && !input.url)
    return { kind: input.kind, note };
  if (
    input.kind === 'public-post' &&
    typeof input.url === 'string' &&
    input.url === input.url.trim() &&
    /^https:\/\/www\.nowcoder\.com\/(?:discuss\/[0-9]{1,24}|feed\/main\/detail\/[a-f0-9]{32})$/.test(
      input.url
    )
  ) {
    return { kind: input.kind, url: input.url, note };
  }
  throw new DraftError(
    '仅记录已人工核对的牛客公开原帖链接（不含参数）或自主观察'
  );
}

export function copyOf(input: any, sources: Source[]): Copy {
  const title = field(input.title, 20, '标题');
  const body = field(input.body, 2000, '正文');
  if (/[\r\n]/.test(title)) throw new DraftError('标题须为一行');
  if (
    !Number.isInteger(input.expected) ||
    input.expected < 1 ||
    input.expected > MAX_IMAGES
  )
    throw new DraftError(`请指定 1 至 ${MAX_IMAGES} 张配图`);
  if (!Array.isArray(input.tags) || input.tags.length > 10)
    throw new DraftError('标签最多 10 个');
  const tags: string[] = input.tags.map((tag: unknown) =>
    field(tag, 24, '标签').replace(/^#/, '')
  );
  if (
    tags.some(t => !t || /[#\s]/.test(t)) ||
    new Set(tags).size !== tags.length
  )
    throw new DraftError('请去掉空白或重复的标签');
  return { title, body, tags, sources, expected: input.expected };
}

export function orderedImages(
  ids: unknown,
  current: ImageRef[],
  expected: number
): ImageRef[] {
  if (
    !Array.isArray(ids) ||
    ids.length > expected ||
    new Set(ids).size !== ids.length
  )
    throw new DraftError('图片顺序有误，不能重复或超过计划张数');
  return ids.map(id => {
    const image = current.find(item => item.id === id);
    if (!image) throw new DraftError('只能使用本稿已上传的图片');
    return image;
  });
}

// Ratings refer to what the operator actually saw, not a mutable slot or revision.
export function copyFingerprint(s: Snapshot) {
  return sha(JSON.stringify({
    title: s.title,
    body: s.body,
    tags: s.tags,
    expected: s.expected,
    images: s.images.map(({ id, digest }) => ({ id, digest })),
  }));
}

export function tasteOf(input: unknown): Taste | null {
  if (input === null) return null;
  if (input === 'good' || input === 'bad') return input;
  throw new DraftError('评价只能为喜欢、不喜欢或撤销');
}

// Private taste note: only a bad rating can carry a reason. Empty is valid.
export function tasteReasonOf(taste: Taste | null, input: unknown) {
  if (input == null || (typeof input === 'string' && !input.trim())) return undefined;
  if (taste !== 'bad') throw new DraftError('仅不喜欢评价可填写理由');
  return field(input, 300, '不喜欢理由');
}

export function topicCandidatesOf(input: unknown): TopicCandidate[] {
  if (!Array.isArray(input) || !input.length || input.length > 12)
    throw new DraftError('每组候选选题为 1 至 12 条');
  const seen = new Set<string>();
  return input.map(t => {
    const title = field(t?.title, 80, '选题标题');
    const conflict = field(t?.conflict, 300, '选题冲突');
    const heat = field(t?.heat, 160, '观察热度');
    if (/[\r\n]/.test(title)) throw new DraftError('选题标题须为一行');
    const validUrl = (u: unknown): u is string =>
      typeof u === 'string' && /^https:\/\/www\.nowcoder\.com\/(?:discuss\/[0-9]{1,24}|feed\/main\/detail\/[a-f0-9]{32})$/.test(u);
    const url = t?.url;
    const supportingUrl = t?.supportingUrl;
    if (!validUrl(url) || (supportingUrl != null && (!validUrl(supportingUrl) || supportingUrl === url)))
      throw new DraftError('选题须使用已核实的牛客公开原帖链接（不含参数）');
    const observedAt = t?.observedAt;
    if (typeof observedAt !== 'string' ||
        !/^20\d\d-\d\d-\d\d(?:T\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d))?$/.test(observedAt) ||
        !Number.isFinite(Date.parse(observedAt)))
      throw new DraftError('请记录实际观察日期或带时区的时间');
    dayKey(observedAt.slice(0, 10));
    const id = sha(JSON.stringify({ title, conflict, url, supportingUrl }));
    if (seen.has(id)) throw new DraftError('请去掉重复的候选选题');
    seen.add(id);
    // Never accept externally supplied id, rating or actor information.
    return { id, title, conflict, url, observedAt, heat, ...(supportingUrl ? { supportingUrl } : {}) };
  });
}

function publicTaste(f: TasteFeedback | undefined, fingerprint: string) {
  return f?.fingerprint === fingerprint && f.taste
    ? { taste: f.taste, at: f.at, fingerprint, actor: maskPhone(f.actor), ...(f.taste === 'bad' && f.reason ? { reason: f.reason } : {}) }
    : null;
}

export function publicRow(row: RecordRow) {
  const { snapshot: s, ...meta } = row;
  return {
    ...meta,
    actor: maskPhone(row.actor),
    edition: !!s.edition,
    ready: !!(
      s.edition &&
      s.verifiedAt &&
      !s.failure &&
      s.expected &&
      s.images.length === s.expected
    ),
    title: s.title,
    body: s.body,
    tasteFeedback: publicTaste(s.tasteFeedback, copyFingerprint(s)),
    topicCandidates: (s.topicCandidates || []).map(t => ({
      ...t,
      tasteFeedback: publicTaste(t.tasteFeedback, t.id),
    })),
    tags: s.tags,
    sources: s.sources,
    completeArticle: s.completeArticle,
    evidence: s.evidence,
    expected: s.expected,
    images: s.images.map(({ id, format, size, width, height }) => ({
      id,
      format,
      size,
      width,
      height,
    })),
    status: s.publishedAt ? 'published' : 'draft',
    publishedAt: s.publishedAt,
    failure: s.failure && failureLabels[s.failure],
    failureCode: s.failure,
    reviewed: s.reviewed && {
      ...s.reviewed,
      actor: maskPhone(s.reviewed.actor),
    },
    origin: s.manual ? 'manual' : 'daily',
    hasCopy: !!s.title,
  };
}
