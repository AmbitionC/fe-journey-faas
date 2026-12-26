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

async function snapshot(row, home) {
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
    r => r.channel === channel && !used.has(r.url) && !used.has(r.sourceHash)
  );
}

async function choose(directory, channel, day, home, requested) {
  const rows = await candidates(directory, channel, day);
  const row = requested ? rows.find(r => r.sourceHash === requested) : rows[0];
  check(row, requested ? 'unapproved_source' : 'source_exhausted');
  const data = await snapshot(row, home);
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
      ? { company: row.company, role: row.role, round: row.round, items: items.map(summary) }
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
    const { questions, intro } = input;
    check(
      [company, role, round].every(t => title.includes(t)) &&
        typeof intro === 'string' &&
        intro.includes('候选人自述') &&
        intro.length <= 100 &&
        !/[\r\n]/.test(intro),
      'context'
    );
    check(
      Array.isArray(questions) &&
        questions.length === items.length &&
        questions.every(q => typeof q === 'string' && q.trim() === q && q && !/[\r\n]/.test(q)),
      'coverage'
    );
    source.interview = {
      company,
      role,
      round,
      anchors: items.map((s, i) => [sha(s), sha(questions[i])]),
    };
    body = intro + '\n\n' + questions.map((q, i) => i + 1 + '、' + q).join('\n');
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
