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
      presentation?: { style: 'editorial-v1' | 'direct-v2'; introHash: string; discussionHash?: string };
    };
    discussion?: { count: number; observedAt: string; hash: string };
    selection?:
      | { kind: 'own-history-v1'; views: number; observedAt: string; receiptHash: string; rankingHash: string }
      | { kind: 'trend-board-v1'; rank: number; hotness: number; observedAt: string; receiptHash: string; rankingHash: string };
  };
}

const hash = (s: unknown) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const instant = (s: unknown) =>
  typeof s === 'string' && s.length <= 35 && /^\d{4}-\d{2}-\d{2}T/.test(s)
    ? Date.parse(s)
    : NaN;
const invalid = () =>
  new DraftError('定时稿需要核验完整来源、原序正文和原生图片记录');

// The host must also make the semantic/editorial judgment. These narrow guards only
// reject obvious incompatible formatting, unsupported claims and fabricated personas.
const extraNumber = /^\s*(?:\d{1,3}|[０-９]{1,3}|[一二三四五六七八九十百零]+)[.．、)）]\s*\S/m;
const unsupportedEditorial = /整理自(?:一份)?候选人自述|我(?:昨天|今天|上周|刚刚|刚|亲自|亲身|当时)?(?:面(?:试)?(?:了|完(?:了)?)|去面试了|参加了.{0,12}面试|拿到了?.{0,12}offer)|面试官(?:问我|追问我|对我说|让我)|我(?:参加|经历)(?:了)?[^。！？\n]{0,15}面试|包过|保过|必过|必挂|全网最高频|所有(?:后端|开发)[^。！？\n]{0,12}都[^。！？\n]{0,8}(?:AI|Agent|大模型)/i;
const answerMarker = /(?:标准答案|参考答案|答案|解答思路|答题思路)\s*[:：]/;
const knownListOnly = /我把题目按顺序放在下面了[。！？]?$/;
const privateLocator = /https?:\/\/|\/Users\/|\b[a-f0-9]{32,}\b|(?:^|\D)1[3-9]\d{9}(?:$|\D)|[\w.+-]+@[\w-]+\./i;
// New drafts reject the specific observer-review opening; historic v1 remains exact.
const observerOpening = /(?:^|[。！？!?，,；;：:\n])\s*(?:看完|读完)(?:这场|这篇|这份)?[^。！？\n]{0,70}(?:面经|一面|二面|三面|终面|面试)[，,。\s]*(?:我?(?:有点|觉得|感到|发现|想))/;
const omittedPersona = /(?:^|[。！？!?，,；;：:\n])\s*(?:刚刚?|昨天|今天|前天|上周|亲自|亲身)(?:去)?(?:面(?:试)?(?:了|完(?:了)?)|参加了[^。！？\n]{0,12}面试)/;
function editorialIntro(intro: string, title: string, context: string[], style: 'editorial-v1' | 'direct-v2') {
  return intro.length >= (style === 'editorial-v1' ? 20 : 1) && intro.length <= 400 &&
    (style === 'editorial-v1' ? intro.includes('我') : (!observerOpening.test(title + '\n' + intro) && !omittedPersona.test(title + '\n' + intro))) &&
    intro.split('\n\n').every(p => p && p.trim() === p && !/[\r\n]/.test(p)) &&
    !extraNumber.test(intro) && !knownListOnly.test(intro) && !unsupportedEditorial.test(title + '\n' + intro) &&
    !privateLocator.test(title + '\n' + intro) &&
    context.every(v => (title + '\n' + intro.split('\n\n')[0]).includes(v));
}
function editorialDiscussion(text: string) {
  return !!text && text.trim() === text && text.length <= 100 && !/[\r\n]/.test(text) &&
    /[?？]$/.test(text) && (text.match(/[?？]/g) || []).length === 1 && !extraNumber.test(text) &&
    !unsupportedEditorial.test(text) && !privateLocator.test(text);
}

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
    // A prepared selection has its own evidence type; it is never a weaker
    // discussion snapshot. The private host must verify immutable source bytes.
    if (Object.prototype.hasOwnProperty.call(p, 'selection')) {
      const s = p.selection;
      if (!s || typeof s !== 'object' || Array.isArray(s)) throw invalid();
      const own = s.kind === 'own-history-v1';
      const trend = s.kind === 'trend-board-v1';
      const expected = ['kind', 'observedAt', 'receiptHash', 'rankingHash', ...(own ? ['views'] : ['rank', 'hotness'])].sort();
      const selectedDay = new Date(instant(p.checkedAt) + 8 * 3600000).toISOString().slice(0, 10);
      const days = (Date.parse(scope.day) - Date.parse(selectedDay)) / 86400000;
      if (
        JSON.stringify(Object.keys(p).sort()) !== JSON.stringify(['checkedAt', 'published', 'selection', 'sourceHash', 'url']) ||
        (!own && !trend) ||
        JSON.stringify(Object.keys(s).sort()) !== JSON.stringify(expected) ||
        !hash(s.receiptHash) || !hash(s.rankingHash) ||
        !(instant(p.published) <= instant(s.observedAt) && instant(s.observedAt) <= instant(p.checkedAt)) ||
        instant(p.checkedAt) - instant(s.observedAt) > 86400000 ||
        !Number.isInteger(days) || days < 0 || days > 7 ||
        (own && (!Number.isSafeInteger(s.views) || s.views < 1000)) ||
        (trend && (p.sourceHash !== s.receiptHash || !Number.isSafeInteger(s.rank) || s.rank < 1 || s.rank > 1000 ||
          !Number.isSafeInteger(s.hotness) || s.hotness < 1))
      ) throw invalid();
      source.selection = own
        ? { kind: 'own-history-v1', views: s.views, observedAt: s.observedAt, receiptHash: s.receiptHash, rankingHash: s.rankingHash }
        : { kind: 'trend-board-v1', rank: s.rank, hotness: s.hotness, observedAt: s.observedAt, receiptHash: s.receiptHash, rankingHash: s.rankingHash };
    } else {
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
    }
  } else {
    const item = p.interview;
    const company = field(item?.company, 20, '公司');
    const role = field(item?.role, 20, '岗位');
    const round = field(item?.round, 20, '轮次');
    const anchors = item.anchors;
    if (p.discussion || Object.prototype.hasOwnProperty.call(p, 'selection') || !Array.isArray(anchors) || !anchors.length || anchors.length > 50)
      throw invalid();
    const bodyLines = copy.body.split('\n');
    let lines: string[], presentation: NonNullable<NonNullable<Edition['source']['interview']>['presentation']> | undefined;
    if (item.presentation == null) {
      // Historical frozen manifests/records must remain readable and re-verifiable.
      const [intro, gap, ...oldLines] = bodyLines;
      if (
        ![company, role, round].every(v => copy.title.includes(v)) ||
        !intro.includes('候选人自述') || intro.length > 100 || gap !== ''
      ) throw invalid();
      lines = oldLines;
    } else {
      const meta = item.presentation;
      if (privateLocator.test([copy.title, copy.body, ...copy.tags].join('\n'))) throw invalid();
      if ((meta.style !== 'editorial-v1' && meta.style !== 'direct-v2') || !hash(meta.introHash) ||
          (meta.discussionHash != null && !hash(meta.discussionHash))) throw invalid();
      const first = bodyLines.findIndex(line => /^1、/.test(line));
      if (first < 2 || bodyLines[first - 1] !== '') throw invalid();
      const intro = bodyLines.slice(0, first - 1).join('\n');
      if (!editorialIntro(intro, copy.title, [company, role, round], meta.style) ||
          sha(intro) !== meta.introHash) throw invalid();
      lines = bodyLines.slice(first, first + anchors.length);
      const tail = bodyLines.slice(first + anchors.length);
      if (meta.discussionHash != null) {
        if (tail.length !== 2 || tail[0] !== '' ||
            !editorialDiscussion(tail[1]) || sha(tail[1]) !== meta.discussionHash) throw invalid();
      } else if (tail.length) throw invalid();
      presentation = {
        style: meta.style,
        introHash: meta.introHash,
        ...(meta.discussionHash != null && { discussionHash: meta.discussionHash }),
      };
    }
    if (
      lines.length !== anchors.length ||
      !lines.every((line, i) => {
        const prefix = String(i + 1) + '、';
        const pair = anchors[i];
        const question = line.slice(prefix.length);
        return (
          line.startsWith(prefix) &&
          question.trim() &&
          question === question.trim() &&
          (!presentation || !answerMarker.test(question)) &&
          Array.isArray(pair) &&
          pair.length === 2 &&
          hash(pair[0]) &&
          sha(question) === pair[1]
        );
      })
    ) throw invalid();
    source.interview = { company, role, round, anchors, ...(presentation && { presentation }) };
  }
  return { source, tool: 'image_gen', prompts: raw.prompts };
}
