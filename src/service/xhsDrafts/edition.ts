import { Copy, DraftError, field, Scope, sha } from './model';

// Private evidence. Keep only immutable references, never author data, raw text, provider
// credentials or a caller-supplied URL to fetch. The local producer checks the frozen bytes.
export interface Edition {
  tool: 'image_gen';
  prompts: string[];
  source: {
    url: string;
    published: string;
    checkedAt: string;
    sourceHash: string;
    interview?: {
      company: string;
      role: string;
      round: string;
      anchors: string[][];
    };
    discussion?: { count: number; observedAt: string; hash: string };
  };
}

const hash = (s: unknown) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const instant = (s: unknown) =>
  typeof s === 'string' && s.length <= 35 && /^\d{4}-\d{2}-\d{2}T/.test(s)
    ? Date.parse(s)
    : NaN;
const invalid = () =>
  new DraftError('定时稿需要核验完整来源、原序正文和原生图片记录');

export function editionOf(raw: any, copy: Copy, scope: Scope): Edition {
  const p = raw?.source;
  if (
    scope.slot !== 1 ||
    copy.sources.length ||
    copy.completeArticle ||
    copy.evidence ||
    raw?.tool !== 'image_gen' ||
    !Array.isArray(raw.prompts) ||
    raw.prompts.length !== copy.expected ||
    !raw.prompts.every(hash) ||
    !hash(p?.sourceHash) ||
    typeof p.url !== 'string' ||
    !/^https:\/\/www\.nowcoder\.com\/(?:discuss\/[0-9]{1,24}|feed\/main\/detail\/[a-f0-9]{32})$/.test(
      p.url
    ) ||
    !(
      instant(p.published) <= instant(p.checkedAt) &&
      instant(p.checkedAt) <= Date.now() + 60000
    ) ||
    /https?:\/\/|\/Users\/|\b[a-f0-9]{32,}\b/i.test(
      [copy.title, copy.body, ...copy.tags].join('\n')
    )
  )
    throw invalid();

  const source: Edition['source'] = {
    url: p.url,
    published: p.published,
    checkedAt: p.checkedAt,
    sourceHash: p.sourceHash,
  };
  if (scope.channel === 'traffic') {
    const d = p.discussion;
    if (
      p.interview ||
      !hash(d?.hash) ||
      !Number.isSafeInteger(d.count) ||
      d.count < 15 ||
      !(
        instant(p.published) <= instant(d.observedAt) &&
        instant(d.observedAt) <= instant(p.checkedAt)
      )
    )
      throw invalid();
    source.discussion = {
      count: d.count,
      observedAt: d.observedAt,
      hash: d.hash,
    };
  } else {
    const item = p.interview;
    const company = field(item?.company, 20, '公司');
    const role = field(item?.role, 20, '岗位');
    const round = field(item?.round, 20, '轮次');
    const [intro, gap, ...lines] = copy.body.split('\n');
    const anchors = item.anchors;
    if (
      p.discussion ||
      ![company, role, round].every(v => copy.title.includes(v)) ||
      !intro.includes('候选人自述') ||
      intro.length > 100 ||
      gap !== '' ||
      !Array.isArray(anchors) ||
      !anchors.length ||
      anchors.length > 50 ||
      lines.length !== anchors.length ||
      !lines.every((line, i) => {
        const prefix = String(i + 1) + '、';
        const pair = anchors[i];
        const question = line.slice(prefix.length);
        return (
          line.startsWith(prefix) &&
          question.trim() &&
          question === question.trim() &&
          Array.isArray(pair) &&
          pair.length === 2 &&
          hash(pair[0]) &&
          sha(question) === pair[1]
        );
      })
    )
      throw invalid();
    source.interview = { company, role, round, anchors };
  }
  return { source, tool: 'image_gen', prompts: raw.prompts };
}
