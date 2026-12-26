import { Field, ResumeDocument, check } from './input';
import { Dimension, Selection, Unit, dimensions, weights } from './prompt';

const guidance: Record<string, [string, string, string]> = {
  generic: [
    '自评缺少支撑',
    '读者很难从自评判断你具体做了什么。',
    '删掉笼统的性格描述，用一条已有的具体行动替代。',
  ],
  duplicate: [
    '相似信息重复出现',
    '同一信息分散在不同位置，会挤占项目细节。',
    '同类内容留在最匹配的小节，重复处删去。',
  ],
  stack: [
    '技术名词缺少使用场景',
    '只列技术名称，读者不易分辨实际使用范围。',
    '把技能同已有任务放在一起。没用过的技术不要补入。',
  ],
  precise: [
    '事实可以更靠前',
    '已有能说明经历的具体内容，值得让读者先看到。',
    '把这条事实放在相关小节开头，省去开场自评。',
  ],
  ownership: [
    '个人分工不够清楚',
    '团队做的事和你负责的环节还不易区分。',
    '保留原来的参与程度，单独写出你动手完成的环节。',
  ],
  outcome: [
    '结果缺少验证',
    '已经能看到动作，读者还不知道怎么判断它有效。',
    '先讲清动作。确有测试记录时，再补验证方法或可核对的现象。',
  ],
  decision: [
    '缺少技术选择依据',
    '读者能看到做法，还不容易理解选择它的原因。',
    '把已有的任务和做法并列，再回想当时最关键的约束。',
  ],
  specific: [
    '项目证据可以分层',
    '原文中有具体行动，分开陈述更容易看清贡献。',
    '把任务、行动和已验证的结果分开说，避免混在一个长句里。',
  ],
  dense: [
    '信息集中在一处',
    '多项事实挤在一起，快速浏览时容易漏读。',
    '把每项事实独立成行，先删重复句，再调整字号和行距。',
  ],
  long: [
    '一句承担了多件事',
    '长句里不易找到动作和结果的边界。',
    '在动作切换处换行，一行只讲一个重点。',
  ],
  structure: [
    '重点可以更突出',
    '当前表达需要读完整段才能定位重点。',
    '把关键短句独立成一条，使用一致的项目符号。',
  ],
  readable: [
    '短句可以独立展示',
    '这条信息适合被快速扫读。',
    '把相似的句子统一成同一层级的要点。',
  ],
};
const fieldLabels: Record<Field, string> = {
  age: '年龄',
  origin: '籍贯或户籍',
  birth: '出生日期',
  gender: '性别',
  marriage: '婚育情况',
  address: '详细地址',
  photo: '照片',
};
const questions: Record<string, string> = {
  ownership: '其中哪一步由你独立完成，哪一步是与同事协作？',
  verify: '你用什么方法验证效果？还有可复查的用例、日志或前后对照吗？',
  tradeoff: '当时还考虑过什么做法？最后是哪一条约束影响了选择？',
  failure: '遇到异常时怎么定位和恢复？有实际处置记录吗？',
  scope: '这项工作覆盖了哪些场景，还有哪些限制？',
};

function citation(u: Unit) {
  // Keep the entire source line when possible. This preserves qualifiers such as
  // “在测试环境中” or “协助” that a clause-only extract could silently change.
  check(u.eligible, 'OUTPUT');
  return { id: u.id, page: u.page, text: u.context };
}
function canJoin(doc: ResumeDocument, lead: Unit) {
  const title = doc.blocks.find(b => b.id === lead.group);
  return (
    !!title &&
    title.page === lead.page &&
    !doc.tables &&
    !(lead.page && doc.pages?.[lead.page - 1]?.columns) &&
    /^[\s•\-\d.、)】）]*(?:【|\[)?(?:项目(?:名称|[一二三四五六七八九十A-Z0-9]+|[:：])|project\s*(?:#?\d+|[:：]))/i.test(
      title.text
    )
  );
}
function projectDetail(
  p: Selection['projects'][number],
  refs: Map<string, Unit>,
  doc: ResumeDocument
) {
  const lead = refs.get(p.lead);
  const read = (key: string | null) => {
    if (!key) return null;
    const unit = refs.get(key);
    if (
      unit.id !== lead.id &&
      (doc.tables ||
        lead.page !== unit.page ||
        (lead.page && doc.pages[lead.page - 1].columns))
    )
      return null;
    return citation(unit);
  };
  const strategy = read(p.strategy);
  const parts = {
    task: read(p.task),
    action: read(p.action),
    result: read(p.result),
  };
  const uniqueLines = new Set<number>();
  const lines = [
    parts.task &&
      '当时的任务是' +
        parts.task.text.replace(/^(?:项目)?任务(?:是|[：:])\s*/, ''),
    parts.action && '具体工作包括' + parts.action.text,
    parts.result &&
      '可以核实的结果是' +
        parts.result.text.replace(/^结果(?:是|[：:])\s*/, ''),
  ].filter((line, i) => {
    const src = [parts.task, parts.action, parts.result][i];
    if (!line || uniqueLines.has(src.id)) return false;
    uniqueLines.add(src.id);
    return true;
  });
  return {
    lead: read(p.lead),
    ...parts,
    speech:
      lines.length &&
      (canJoin(doc, lead) ||
        (uniqueLines.size === 1 && uniqueLines.has(lead.id)))
        ? lines.map(t => t.replace(/[。.;；]+$/, '') + '。').join('\n')
        : read(p.lead).text,
    question: questions[p.question],
    strategy: strategy
      ? {
          source: strategy,
          question:
            '这项选择有哪些优势和限制？外部有哪些机会与风险？只讨论实际比较过的方案。',
        }
      : null,
  };
}

// Only strip introductory filler. Never replace verbs such as “协助”, “参与”,
// “尝试” or “计划” or turn a test result into a production claim.
function concise(text: string) {
  const revised = text
    .replace(
      /^(?:在本项目中|在这个项目中|在该项目中|项目描述|工作内容)[，,:：]?\s*/u,
      ''
    )
    .replace(/^(?:本人|我)(?=主要负责|参与|协助|尝试|计划|负责)/u, '')
    .replace(/^(主要负责|负责|参与|协助)了(?=.{2})/u, '$1')
    .replace(/([，,])\s*(?:此外|同时还|另外还)[，,]?/gu, '$1');
  return revised.trim() || text;
}

// Remove only an isolated, complete self-description at the start. Do
// not rewrite contrast, scope, negation or the following factual clause.
function withoutFiller(text: string) {
  const rest = text.replace(
    /^(?:(?:自我评价|个人优势)\s*[:：]\s*)?(?:(?:工作)?认真负责|善于沟通|学习能力强|责任心强|吃苦耐劳)[，,；;。]\s*/u,
    ''
  );
  if (
    rest === text ||
    !/协助|参与|整理|开发|实现|编写|测试|排查|搭建|负责|设计|维护|验证|记录/u.test(
      rest
    )
  )
    return null;
  return rest;
}

function layoutEvidence(doc: ResumeDocument) {
  const chars = doc.blocks.reduce(
    (n, b) => n + b.text.replace(/\s/g, '').length,
    0
  );
  const pages =
    doc.pages?.map(p => ({
      ...p,
      charsPerLine: Math.round((p.chars / p.lines) * 10) / 10,
      smallPercent: Math.round((p.small / p.chars) * 100),
    })) || null;
  const advice = pages
    ? [
        pages.length > 1
          ? '校招或初级岗位可优先压到一页。经历较多时，可保留与岗位相关的多页内容。'
          : '当前是一页。保留必要的项目证据，不用再为凑篇幅缩小字号。',
        pages.some(p => p.columns) &&
          '检测到可能的分栏，提取顺序请与原件核对。',
        pages.some(p => p.smallPercent >= 20) &&
          '有较多文字的字框高度小于 9 pt，请检查实际阅读效果。',
      ]
        .filter(Boolean)
        .join('')
    : 'DOCX 的页数和分页随字体、纸张与软件而变，未测实际页数。可导出文字版 PDF 再检查。';
  return {
    format: doc.format,
    source: 'client' as const,
    edited: doc.edited,
    pages,
    paragraphs: doc.paragraphs,
    tables: doc.tables,
    chars,
    advice,
  };
}

export function buildReport(
  doc: ResumeDocument,
  value: Selection,
  units: Unit[]
) {
  const refs = new Map(units.map(u => [u.key, u]));
  const projects = value.projects.map(p => projectDetail(p, refs, doc));
  const layout = layoutEvidence(doc);
  const flags = doc.flags.map(f => ({
    name: fieldLabels[f.type],
    position: f.position,
  }));
  function basis(key: Dimension, unit: Unit) {
    if (key === 'project') {
      const p = projects[0];
      const missing = [
        !p.task && '任务',
        !p.action && '行动',
        !p.result && '验证结果',
      ].filter(Boolean);
      return missing.length
        ? '这个项目还需核实' + missing.join('、') + '。'
        : '任务、行动与结果均有原文可查。';
    }
    if (key === 'layout') {
      const page = unit.page && layout.pages?.[unit.page - 1];
      return page
        ? '本页共 ' +
            page.lines +
            ' 行，平均每行 ' +
            page.charsPerLine +
            ' 字。'
        : '该段有 ' +
            unit.context.replace(/\s/g, '').length +
            ' 个非空白字符。';
    }
    const count = doc.blocks.filter(b => b.text === unit.context).length;
    return count > 1 ? '相同文字出现了 ' + count + ' 次。' : '';
  }
  const ratings = dimensions.map(key => {
    const rate = value[key];
    const ref = rate && refs.get(rate.ref);
    const [title, reason] = rate
      ? guidance[rate.issue]
      : [
          '未找到可核对的项目',
          '在已提交的文字中没有可定位的项目任务，未计入总分。',
        ];
    return {
      key,
      weight: weights[key],
      score: rate?.score ?? null,
      title,
      reason: reason + (ref ? basis(key, ref) : ''),
      source: ref ? { id: ref.id, page: ref.page } : null,
    };
  });
  const coverage = ratings.reduce(
    (n, r) => n + (r.score === null ? 0 : r.weight),
    0
  );
  const overall = Math.round(
    ratings.reduce((n, r) => n + (r.score ?? 0) * r.weight, 0) / 100
  );
  // No free-form model string is displayed or persisted. Examples only use source clauses.
  function edit(key: Dimension) {
    const rate = value[key];
    const ref = refs.get(rate.ref);
    const [title, reason, defaultTip] = guidance[rate.issue];
    let tip = defaultTip;
    const source = citation(ref);
    const siblings = units.filter(
      u => u.id === ref.id && u.context === ref.context
    );
    const single = '• ' + source.text;
    let after = single;
    let supporting: ReturnType<typeof citation>[] = [];
    if (key === 'project') {
      const p = projects[0];
      // Direct edits can juxtapose an adjacent task and action only under
      // an explicit section heading. Never stitch them into a causal claim.
      if (
        canJoin(doc, ref) &&
        p.task &&
        p.action?.id === source.id &&
        p.task.id === source.id - 1 &&
        p.task.page === source.page &&
        p.task.text !== source.text
      ) {
        after =
          '任务｜' +
          p.task.text.replace(/^(?:项目)?任务(?:是|[：:])\s*/, '') +
          '\n参与工作｜' +
          concise(source.text);
        supporting = [p.task];
      } else {
        after =
          (p.action?.id === source.id ? '参与工作｜' : '项目经历｜') +
          concise(source.text);
      }
    } else if (key === 'focus') {
      const action =
        projects.find(p => p.action && p.action.id !== projects[0]?.lead.id)
          ?.action || projects[0]?.action;
      const fact = rate.issue === 'generic' && withoutFiller(source.text);
      const duplicate =
        rate.issue === 'duplicate' &&
        units.find(
          u =>
            u.eligible &&
            u.id !== ref.id &&
            u.context === source.text &&
            doc.blocks.find(b => b.id === u.id)?.text === u.context
        );
      if (fact) {
        tip = '去掉句首没有证据的自评，保留同句里的实际行动和限制条件。';
        after = '• ' + fact;
      } else if (
        duplicate &&
        doc.blocks.find(b => b.id === ref.id)?.text === source.text
      ) {
        supporting = [citation(duplicate)];
        tip =
          '两处文字相同。确认是同一件事后，保留另一处，删去本行。如果是不同经历，请分别写清场景。';
        after = '';
      } else if (
        (rate.issue === 'generic' || rate.issue === 'stack') &&
        action &&
        action.text !== source.text
      ) {
        tip =
          rate.issue === 'generic'
            ? '删去这句空泛自评，把已有的具体行动放在所属项目中，只写一次。'
            : '用已有行动说明实际用法。确认对应关系后，再把这条行动放回所属项目。';
        after = '• ' + concise(action.text);
        supporting = [action];
      } else if (rate.issue === 'duplicate') {
        tip =
          '核对相似内容是否指同一件事。若相同，只保留下面一条。不同经历请保留各自的上下文。';
        after = '• ' + concise(source.text);
      } else if (rate.issue === 'generic') {
        // The empty replacement means deleting the redundant line.
        after = '';
        tip = '整句删去。保留能由经历核对的事实，不补入新的经历或结果。';
      } else {
        after = (rate.issue === 'stack' ? '技能｜' : '要点｜') + source.text;
      }
    } else if (
      siblings.length > 1 &&
      siblings.every(u => u.text.length <= 100) &&
      siblings.map(u => u.text).join('').length <= 150
    ) {
      const sentences = source.text
        .split(/[；;。]/u)
        .map(t => t.trim())
        .filter(Boolean);
      // Keep restrictions, negations and scope attached to their whole sentence.
      after =
        sentences.length > 1
          ? sentences.map(t => '• ' + t).join('\n')
          : '• ' + source.text.replace(/[，,](?=\D)/gu, '\n  ');
    }
    return { key, title, reason, tip, source, after, supporting };
  }
  const ordered = ratings
    .filter(r => r.score !== null)
    .sort((a, b) =>
      a.key === 'project' ? -1 : b.key === 'project' ? 1 : a.score - b.score
    );
  const edits = ordered.map(r => edit(r.key));
  check(edits.length >= 2, 'OUTPUT');
  // Retain the project first, then prefer an independent improvement. A
  // single-project CV may reuse a fact in the focus edit: pick layout instead.
  const used = new Set([
    edits[0].source.id,
    ...edits[0].supporting.map(s => s.id),
  ]);
  const independent = edits.findIndex(
    (e, i) =>
      i > 0 &&
      !used.has(e.source.id) &&
      e.supporting.every(s => !used.has(s.id)) &&
      e.after !== edits[0].after
  );
  if (independent > 1) edits.splice(1, 0, edits.splice(independent, 1)[0]);
  const summary = { overall, coverage, ratings, layout, flags };
  const preview = {
    ...summary,
    access: 'preview' as const,
    edits: edits.slice(0, 2),
    remaining: edits.length - 2,
    projectCount: projects.length,
  };
  const nextSteps: Record<Dimension, string> = {
    focus: flags.length
      ? '确认岗位是否要求这些个人字段。删掉无关字段后，检查是否还存在重复的技能和自评。'
      : '检查每个技能能否对应到一件做过的事。删掉讲不出实例的表述。',
    project: projects[0]?.result
      ? '用原始记录核对结果的适用范围，分清个人和团队的贡献。'
      : '翻查测试记录、提交记录或交付物。找不到结果证据时，只写已完成的行动。',
    layout: layout.pages
      ? layout.pages.some(p => p.columns)
        ? '将导出的 PDF 全选复制到纯文本中，对照原件看项目顺序是否错位。'
        : '用正常缩放打开 PDF，检查项目名称是否醒目、行距是否便于扫读。'
      : '用投递时的字体和纸张导出 PDF，再核对换页位置与表格阅读顺序。',
  };
  const full = {
    ...summary,
    access: 'full' as const,
    edits,
    projects,
    plan: ordered.map(r => ({
      key: r.key,
      action: nextSteps[r.key],
      source: r.source,
    })),
  };
  return { preview, full };
}
export type Reports = ReturnType<typeof buildReport>;
