'use strict';
// Selection reads only a local, previously reviewed index. No URLs are fetched.
const fs = require('node:fs/promises');
const path = require('node:path');
const { sha, stamp, check, regular, readState } = require('./xhs-private.cjs');

const clean = s =>
  s
    .replace(/<[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
const strip = s =>
  clean(s)
    .replace(/&nbsp;/gi, ' ')
    .replace(/\u00a0/g, ' ')
    .trim();
const hasLocator = s =>
  /https?:\/\/|\/Users\/|[a-f0-9]{32}|(?:^|\D)1[3-9]\d{9}(?:$|\D)|[\w.+-]+@[\w-]+\./i.test(s);
const validPrompt = s => typeof s === 'string' && s.trim() && s.length <= 4000 && !hasLocator(s);
const extraNumber = /^\s*(?:\d{1,3}|[０-９]{1,3}|[一二三四五六七八九十百零]+)[.．、)）]\s*\S/m;
const unsupportedEditorial = /整理自(?:一份)?候选人自述|我(?:昨天|今天|上周|刚刚|刚|亲自|亲身|当时)?(?:面(?:试)?(?:了|完(?:了)?)|去面试了|参加了.{0,12}面试|拿到了?.{0,12}offer)|面试官(?:问我|追问我|对我说|让我)|我(?:参加|经历)(?:了)?[^。！？\n]{0,15}面试|包过|保过|必过|必挂|全网最高频|所有(?:后端|开发)[^。！？\n]{0,12}都[^。！？\n]{0,8}(?:AI|Agent|大模型)/i;
const answerMarker = /(?:标准答案|参考答案|答案|解答思路|答题思路)\s*[:：]/;
const knownListOnly = /我把题目按顺序放在下面了[。！？]?$/;
const observerOpening = /(?:^|[。！？!?，,；;：:\n])\s*(?:看完|读完)(?:这场|这篇|这份)?[^。！？\n]{0,70}(?:面经|一面|二面|三面|终面|面试)[，,。\s]*(?:我?(?:有点|觉得|感到|发现|想))/;
const omittedPersona = /(?:^|[。！？!?，,；;：:\n])\s*(?:刚刚?|昨天|今天|前天|上周|亲自|亲身)(?:去)?(?:面(?:试)?(?:了|完(?:了)?)|参加了[^。！？\n]{0,12}面试)/;
function editorialIntro(intro, title, context) {
  return typeof intro === 'string' && intro.length > 0 && intro.length <= 400 && !observerOpening.test(title + '\n' + intro) && !omittedPersona.test(title + '\n' + intro) &&
    intro.split('\n\n').every(p => p && p.trim() === p && !/[\r\n]/.test(p)) &&
    !extraNumber.test(intro) && !knownListOnly.test(intro) && !unsupportedEditorial.test(title + '\n' + intro) &&
    !hasLocator(title + '\n' + intro) &&
    context.every(v => (title + '\n' + intro.split('\n\n')[0]).includes(v));
}
function editorialDiscussion(text) {
  return typeof text === 'string' && text && text.trim() === text && text.length <= 100 &&
    !/[\r\n]/.test(text) && /[?？]$/.test(text) && (text.match(/[?？]/g) || []).length === 1 && !extraNumber.test(text) &&
    !unsupportedEditorial.test(text) && !hasLocator(text);
}


function orderedQuestions(html) {
  check(typeof html === 'string', 'structure');
  const list = [...html.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)].map(m => clean(m[1]));
  if (list.length) {
    check(
      list.every(Boolean) &&
        list.length === (html.match(/<li\b/gi) || []).length &&
        (html.match(/<(ol|ul)\b/gi) || []).length === 1,
      'structure'
    );
    return list;
  }
  const lines = html
    .split(/<br\b[^>]*>|<\/p>/i)
    .map(strip)
    .filter(Boolean);
  const prefix = /^(\d{1,3})[.．、)）]\s*(.+)$/;
  const first = lines.findIndex(s => s.match(prefix)?.[1] === '1');
  if (first >= 0) {
    const items = [];
    let ended = false;
    for (const line of lines.slice(first)) {
      const found = line.match(prefix);
      if (!found) {
        check(/^[\\#＃]/.test(line) && !/[?？]/.test(line), 'structure');
        ended = true;
        continue;
      }
      check(!ended && Number(found[1]) === items.length + 1, 'structure');
      items.push(found[2]);
    }
    return items;
  }
  // Reviewed topic groups: retain every non-heading line, including non-question tasks.
  const start = lines.findIndex(s => /^一、/.test(s));
  check(start >= 0 && lines.slice(0, start).every(s => !/[?？]/.test(s)), 'structure');
  return lines.slice(start).filter(s => !/^([一二三四五六七八九十]+)、[^?？]+$/.test(s));
}

async function archive(file, root, hash) {
  try {
    const data = await regular(file, root, 12 * 1024 * 1024);
    check(sha(data) === hash, 'source_changed');
    return JSON.parse(data);
  } catch {
    // Deleted or unreadable archives must never silently select a different post.
    check(false, 'source_changed');
  }
}

const scopedDay = value => /^20\d\d-\d\d-\d\d$/.test(value || '') && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const beijingDay = value => new Date(Date.parse(value) + 8 * 3600000).toISOString().slice(0, 10);
const canonical = url => typeof url === 'string' && /^https:\/\/www\.nowcoder\.com\/(?:discuss\/\d{1,24}|feed\/main\/detail\/[a-f0-9]{32})$/.test(url);
function selectionTime(published, observedAt, checkedAt, evidenceDay, day) {
  const p = Date.parse(published), o = Date.parse(observedAt), c = Date.parse(checkedAt);
  return Number.isFinite(p) && p <= o && o <= c && c <= Date.now() &&
    c - o <= 86400000 && beijingDay(checkedAt) === evidenceDay &&
    Date.parse(day) >= Date.parse(evidenceDay) && Date.parse(day) - Date.parse(evidenceDay) <= 7 * 86400000;
}
async function selectionSnapshot(row, home, day) {
  const type = row.selectionType, own = type === 'own-history-v1';
  check(row.channel === 'traffic' && (own || type === 'trend-board-v1') &&
    scopedDay(row.evidenceDay) && scopedDay(day) && row.day === day &&
    !row.comments && !row.commentsHash && canonical(row.url), 'selection');
  // Only the existing weekly private evidence hierarchy and original publisher
  // archive are read. The catalogue cannot authorize arbitrary files or URLs.
  const root = path.join(home, 'Documents/Codex', row.evidenceDay, 'XHS-Week');
  const receiptPath = path.join(root, day, 'source-receipt.private.json');
  const rankingPath = path.join(root, own ? 'own-metrics.json' : 'hot-current.json');
  check(row.selectionReceipt === receiptPath && row.ranking === rankingPath, 'selection');
  const receipt = await archive(receiptPath, root, row.selectionHash);
  const ranking = await archive(rankingPath, root, row.rankingHash);
  check(receipt.url === row.url && Array.isArray(ranking.rows) &&
    Number.isSafeInteger(receipt.rank) && receipt.rank >= 1 &&
    ranking.rows.filter(v => v.url === row.url).length === 1, 'selection');
  // The own-history rank is a private shortlist rank, not platform feed order.
  // For a trend board, however, the rank must be the original list position.
  const item = own ? ranking.rows.find(v => v.url === row.url) : ranking.rows[receipt.rank - 1];
  check(item?.url === row.url && (!own ? receipt.rank <= 1000 : true), 'selection');
  let doc, published, observedAt, checkedAt, selection;
  if (own) {
    const ownRoot = path.join(home, '.data-collector/nowcoder-articles');
    check(receipt.type === 'own-public-post' &&
      receipt.sourceReceipt === row.source && receipt.sourceSha === row.sourceHash &&
      [rankingPath, path.basename(rankingPath)].includes(receipt.rankingFile) && receipt.rankingSha === row.rankingHash &&
      /^article-[^/]+\.json$/.test(path.basename(row.source)), 'selection');
    const entry = await archive(row.source, ownRoot, row.sourceHash), r = entry.receipt;
    check(entry.status === 'published' && entry.browser === 'chrome' &&
      typeof entry.accountId === 'string' && entry.accountId.length > 0 &&
      String(entry.preview?.identity?.userId) === entry.accountId &&
      String(r?.accountId) === entry.accountId &&
      entry.contentHash && entry.preview?.contentHash === entry.contentHash &&
      typeof entry.title === 'string' && entry.title && typeof entry.body === 'string' && entry.body &&
      r?.url === row.url && r.title === entry.title && r.body === entry.body &&
      item.titleMatches === true && receipt.titleMatches === true &&
      item.title === entry.title && item.receiptTitle === entry.title &&
      Number.isSafeInteger(item.views) && item.views >= 1000 && item.views === receipt.views &&
      Number.isSafeInteger(item.createdAt) && item.createdAt > 0 &&
      item.createdAt <= Date.parse(r.observedAt) && Date.parse(r.observedAt) <= Date.parse(ranking.observedAt) &&
      receipt.observedAt === ranking.observedAt, 'selection');
    published = new Date(item.createdAt).toISOString();
    observedAt = checkedAt = receipt.observedAt;
    doc = { title: entry.title, text: entry.body };
    selection = { kind: type, views: item.views, observedAt, receiptHash: row.selectionHash, rankingHash: row.rankingHash };
  } else {
    check(receipt.type === 'public-hotlist-topic' &&
      row.source === receiptPath && row.sourceHash === row.selectionHash &&
      receipt.listSha256 === row.rankingHash &&
      receipt.listObservedAt === ranking.observedAt &&
      receipt.rawTitleMatchesHotList === true &&
      typeof receipt.title === 'string' && receipt.title && item.title === receipt.title &&
      typeof receipt.rawVisibleText === 'string' && receipt.rawVisibleText.trim() &&
      Number.isSafeInteger(item.hot) && item.hot >= 1 && receipt.heat === item.hot &&
      Number.isSafeInteger(receipt.createdAt) && receipt.createdAt > 0 &&
      (item.createdAt == null || item.createdAt === receipt.createdAt), 'selection');
    published = new Date(receipt.createdAt).toISOString();
    observedAt = receipt.listObservedAt; checkedAt = receipt.observedAt;
    doc = { title: receipt.title, text: receipt.rawVisibleText };
    selection = { kind: type, rank: receipt.rank, hotness: item.hot, observedAt, receiptHash: row.selectionHash, rankingHash: row.rankingHash };
  }
  check(selectionTime(published, observedAt, checkedAt, row.evidenceDay, day), 'selection');
  return { doc, source: { url: row.url, sourceHash: row.sourceHash, published, checkedAt, selection } };
}

// Historical originals are not modern collector envelopes. This read-only
// adapter is limited to explicitly reviewed weekly receipts and the actual old
// publication/review chain; it never creates a new source or modern receipt.
async function legacyInterviewSnapshot(row, home, day) {
  check(row.channel === 'interview' && row.legacyType === 'verified-historical-interview-v1' &&
    row.selectionType == null && row.day === day && scopedDay(day) && scopedDay(row.evidenceDay) &&
    Date.parse(day) >= Date.parse(row.evidenceDay) && Date.parse(day) - Date.parse(row.evidenceDay) <= 7 * 86400000 &&
    !row.comments && !row.commentsHash && canonical(row.url), 'legacy_scope');
  const root = path.join(home, '.data-collector/reports/nowcoder-daily-content');
  const week = path.join(home, 'Documents/Codex', row.evidenceDay, 'XHS-Week');
  const receiptPath = path.join(week, day, 'source-receipt.private.json');
  check(row.legacyReceipt === receiptPath, 'legacy_path');
  const r = await archive(receiptPath, week, row.legacyHash);
  const relative = path.relative(root, row.source);
  const match = relative.match(/^(20\d\d-\d\d-\d\d\/session-\d{4}\/batch-\d+)\/source\/([a-f0-9]{12})\/source\.json$/);
  check(match && r.type === 'verified-historical-interview' && r.rawFile === row.source &&
    r.sourceHash === row.sourceHash && r.key === row.articleKey, 'legacy_path');
  const [, batch, sourceId] = match;
  const {document: doc} = await archive(row.source, root, row.sourceHash);
  check(doc?.source === 'nowcoder' && doc.kind === 'post' && doc.canonicalUrl === row.url &&
    doc.title && typeof doc.text === 'string' && typeof doc.html === 'string' &&
    Date.parse(doc.publishedAt) <= Date.parse(doc.collectedAt) && Date.parse(doc.collectedAt) <= Date.now() &&
    doc.sourceMetadata?.contentAccess === 'full' && doc.sourceMetadata.questionCount === row.count &&
    doc.sourceMetadata.interviewRound === row.round, 'legacy_source');
  const t = r.officialTerminal, i = r.independentReview;
  const publication = [batch, batch + '/short-publication'].find(b =>
    t?.path === b + '/end-to-end-acceptance.actual.private.json');
  check(publication && i?.originalPath === i?.path && i?.canonicalMatch === true &&
    i.path.startsWith(publication + '/content-review/') &&
    /^(?:session-\d{4}\/)?independent-content-review\.final\.actual\.private\.json$/.test(i.path.slice((publication + '/content-review/').length)), 'legacy_review');
  const terminal = await archive(path.join(root,t.path), root,t.sha256);
  const review = await archive(path.join(root,i.path), root,i.sha256);
  const singleton = (a,v) => Array.isArray(a) && a.length === 1 && a[0] === v;
  check(terminal.status === 'end_to_end_verified' && t.status === terminal.status &&
    terminal.pr === t.pr && Number.isSafeInteger(t.pr) && t.pr > 0 && terminal.sourceCommit === t.commit &&
    /^[a-f0-9]{40}$/.test(t.commit) && terminal.verifiedAt === t.verifiedAt &&
    Date.parse(doc.collectedAt) <= Date.parse(terminal.verifiedAt) && Date.parse(terminal.verifiedAt) <= Date.now() &&
    terminal.interviewsPublished === 1 && terminal.databaseVerified === 1 && Number.isSafeInteger(terminal.readerIndividualOk) && terminal.readerIndividualOk >= 1 &&
    singleton(terminal.articleKeys,r.key) && singleton(terminal.sourceIds,sourceId) &&
    review.decision === 'approved' && singleton(review.articleKeys,r.key) &&
    Array.isArray(review.blockingFindings) && review.blockingFindings.length === 0 &&
    typeof terminal.publicationDigest === 'string' && /^[a-f0-9]{64}$/.test(terminal.publicationDigest) &&
    terminal.publicationDigest === review.publicationDigest, 'legacy_review');
  const final = terminal.evidence?.finalReview;
  check(final?.path === path.join(root,publication,'resource-content-review.final.private.json'), 'legacy_review');
  const wrapper = await archive(final.path,root,final.sha256);
  check(wrapper.decision === 'approved' && wrapper.publicationDigest === terminal.publicationDigest &&
    singleton(wrapper.articleKeys,r.key) && wrapper.independentReview?.path === path.join(root,i.path) &&
    wrapper.independentReview?.sha256 === i.sha256 &&
    Array.isArray(review.sourceEvidence) && review.sourceEvidence.length === 1, 'legacy_review');
  const ev = review.sourceEvidence[0];
  check(ev.path === row.source && ev.sha256 === row.sourceHash && ev.documentJson === true &&
    ev.sourceId === sourceId && ev.articleKey === r.key && ev.canonicalUrl === row.url, 'legacy_review');
  // All original Unicode groups are individually hashed, in order, with no
  // internal gaps. The HTML must independently identify the same exact group
  // starts; complete original text equivalence prevents hidden missing lines.
  const cp = [...doc.text], proofs = r.spanProofs;
  const compact = s => s.replace(/<[^>]*>/g,'').replace(/&nbsp;/gi,' ').replace(/\s+/g,'');
  check(Array.isArray(proofs) && proofs.length === row.count && row.count > 0 && row.count <= 50 &&
    compact(doc.html) === compact(doc.text), 'legacy_coverage');
  let end = null;
  const starts = [], items = [];
  for (const [n,q] of proofs.entries()) {
    const span = q.sourceSpan;
    check(q.position === n+1 && Array.isArray(span) && span.length === 2 && span.every(Number.isSafeInteger) &&
      span[0] >= 0 && span[0] < span[1] && span[1] <= cp.length && (end === null || span[0] === end), 'legacy_coverage');
    const original = cp.slice(...span).join('');
    const found = original.match(/^(\d{1,3})[.．、)）]\s*([\s\S]+)$/);
    check(found && Number(found[1]) === n+1 && sha(original) === q.sourceSpanSha256, 'legacy_coverage');
    starts.push(compact(cp.slice(0,span[0]).join('')).length); items.push(found[2].trim()); end = span[1];
  }
  const pre = compact(cp.slice(0,proofs[0].sourceSpan[0]).join(''));
  const tail = cp.slice(end).join('');
  check(!/[?？]/.test(pre + tail) && !/^\d{1,3}[.．、)）]/.test(tail.trim()), 'legacy_coverage');
  let offset = 0; const htmlStarts = [];
  for (const line of doc.html.split(/<br\b[^>]*>|<\/p>/i).map(compact).filter(Boolean)) {
    let prefix = 0;
    if (offset === 0 && pre && line.startsWith(pre)) prefix = pre.length;
    const found = line.slice(prefix).match(/^(\d{1,3})[.．、)）]/);
    if(found) {check(Number(found[1]) === htmlStarts.length+1,'legacy_coverage');htmlStarts.push(offset+prefix);}
    offset += line.length;
  }
  check(JSON.stringify(htmlStarts) === JSON.stringify(starts), 'legacy_coverage');
  const context = s => s.replace(/[\s｜|·\-]/g,'').toLowerCase();
  check([row.company,row.role,row.round].every(v => typeof v === 'string' && v && context(doc.title).includes(context(v))), 'legacy_context');
  return { doc, items, source:{url:row.url,sourceHash:row.sourceHash,published:doc.publishedAt,checkedAt:stamp()} };
}

async function snapshot(row, home, day) {
  if (row.legacyType != null) return legacyInterviewSnapshot(row,home,day);
  if (row.selectionType != null) return selectionSnapshot(row, home, day);
  const interview = row.channel === 'interview';
  const root = path.join(
    home,
    interview ? '.data-collector/reports/nowcoder-daily-content' : 'Documents/data-collector/牛客网'
  );
  const { document: doc } = await archive(row.source, root, row.sourceHash);
  const url = doc?.canonicalUrl;
  check(
    doc?.source === 'nowcoder' &&
      doc.kind === 'post' &&
      doc.text &&
      doc.title &&
      /^https:\/\/www\.nowcoder\.com\/(?:discuss\/\d{1,24}|feed\/main\/detail\/[a-f0-9]{32})$/.test(
        url
      ) &&
      url === row.url &&
      Date.parse(doc.publishedAt) <= Date.now(),
    'source'
  );
  const source = {
    url,
    sourceHash: row.sourceHash,
    published: doc.publishedAt,
    checkedAt: stamp(),
  };
  if (interview) {
    check(/\/batch-\d+\/[a-f0-9]+\.source\.actual\.private\.json$/.test(row.source), 'source');
    const items = orderedQuestions(doc.html);
    check(
      items.length > 0 && items.length <= 50 && items.length === row.count && items.every(Boolean),
      'coverage'
    );
    const context = doc.title.replace(/[\s｜|·\-]/g, '');
    check(
      [row.company, row.role, row.round].every(
        t => typeof t === 'string' && t && context.includes(t)
      ),
      'context'
    );
    return { doc, items, source };
  }
  const record = await archive(
    row.comments,
    path.join(home, '.data-collector/nowcoder-operations'),
    row.commentsHash
  );
  const snap = record.conversation?.snapshot;
  check(
    row.channel === 'traffic' &&
      path.basename(row.source) === 'source.json' &&
      record.canonicalUrl === url &&
      snap?.coverage?.complete === true &&
      snap.coverage.observed === snap.coverage.total &&
      snap.coverage.observed === row.count &&
      snap.coverage.observed >= 15 &&
      snap.comments?.length === snap.coverage.observed &&
      Date.parse(doc.publishedAt) <= Date.parse(snap.readAt) &&
      Date.parse(snap.readAt) <= Date.now(),
    'discussion'
  );
  source.discussion = {
    observedAt: snap.readAt,
    count: snap.coverage.observed,
    hash: row.commentsHash,
  };
  return { doc, source };
}

async function candidates(directory, channel, day) {
  const catalog = await readState(path.join(directory, 'sources.json'));
  check(catalog?.version === 1 && Array.isArray(catalog.rows), 'no_catalog');
  const used = new Set();
  for (const date of await fs.readdir(directory)) {
    if (!/^20\d\d-\d\d-\d\d$/.test(date)) continue;
    for (const name of ['interview', 'traffic']) {
      if (day === date && name === channel) continue;
      const prior = await readState(path.join(directory, date, name, 'manifest.json'));
      if (prior?.source) {
        used.add(prior.source.url);
        used.add(prior.source.sourceHash);
      }
    }
  }
  return catalog.rows.filter(
    r => r.channel === channel && ((r.selectionType == null && r.legacyType == null) || r.day === day) && !used.has(r.url) && !used.has(r.sourceHash)
  );
}

async function choose(directory, channel, day, home, requested) {
  const rows = await candidates(directory, channel, day);
  const row = requested ? rows.find(r => r.sourceHash === requested) : rows[0];
  check(row, requested ? 'unapproved_source' : 'source_exhausted');
  const data = await snapshot(row, home, day);
  return { row, ...data };
}

// The host reads this local brief as untrusted evidence. No comment, author or URL is needed.
function brief({ row, doc, items, source }) {
  const summary = s =>
    s
      .replace(/https?:\/\/\S+|[@#＃]\S+|[\w.+-]+@[\w-]+\.\w+|1[3-9]\d{9}|[a-f0-9]{24,}/gi, '')
      .trim();
  return {
    channel: row.channel,
    sourceHash: row.sourceHash,
    title: summary(doc.title),
    published: source.published,
    ...(items
      ? { copyPolicy: 'direct-v2', company: row.company, role: row.role, round: row.round, items: items.map(summary) }
      : source.selection
        ? {
          post: summary(doc.text),
          selectionType: source.selection.kind,
          observedAt: source.selection.observedAt,
          ...(source.selection.kind === 'own-history-v1'
            ? { views: source.selection.views }
            : { rank: source.selection.rank, hotness: source.selection.hotness, evidenceLimit: '榜单是选题依据，不是评论摘要或当天仍在榜的证明' }),
        }
        : {
          post: summary(doc.text),
          discussionCount: source.discussion.count,
          observedAt: source.discussion.observedAt,
        }),
  };
}

async function prepare(input, selected) {
  const { row, source, items } = selected;
  check(
    input.channel === row.channel && input.sourceHash === row.sourceHash && input.checked === true,
    'approval'
  );
  const { title, tags, prompts } = input;
  check(
    typeof title === 'string' &&
      title.trim() === title &&
      title &&
      title.length <= 20 &&
      !/[\r\n]/.test(title) &&
      Array.isArray(tags) &&
      tags.length &&
      tags.length <= 10 &&
      new Set(tags).size === tags.length &&
      tags.every(t => typeof t === 'string' && t.length <= 24 && t && !/[#\s]/.test(t)),
    'copy'
  );
  check(
    Array.isArray(prompts) &&
      prompts.length &&
      prompts.length <= 18 &&
      prompts.every(validPrompt) &&
      new Set(prompts).size === prompts.length,
    'prompt'
  );
  let body = input.body;
  if (items) {
    const { company, role, round } = row;
    const { questions, intro, discussion } = input;
    check(
      input.copyPolicy === 'direct-v2' &&
        editorialIntro(intro, title, [company, role, round]) &&
        (discussion == null || editorialDiscussion(discussion)),
      'context'
    );
    check(
      Array.isArray(questions) &&
        questions.length === items.length &&
        questions.every(q => typeof q === 'string' && q.trim() === q && q && !/[\r\n]/.test(q) && !answerMarker.test(q)),
      'coverage'
    );
    source.interview = {
      company,
      role,
      round,
      anchors: items.map((s, i) => [sha(s), sha(questions[i])]),
      presentation: {
        style: 'direct-v2',
        introHash: sha(intro),
        ...(discussion != null && { discussionHash: sha(discussion) }),
      },
    };
    body = intro + '\n\n' + questions.map((q, i) => i + 1 + '、' + q).join('\n') +
      (discussion != null ? '\n\n' + discussion : '');
  }
  check(
    typeof body === 'string' &&
      body.trim() === body &&
      body &&
      body.length <= 2000 &&
      !hasLocator([body, title, ...tags].join('\n')),
    'copy'
  );
  return { source, title, tags, body, pages: prompts.map(prompt => ({ prompt, attempts: [] })) };
}
module.exports = { orderedQuestions, prepare, choose, brief, snapshot, validPrompt };
