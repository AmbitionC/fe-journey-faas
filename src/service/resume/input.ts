/** The HTTP boundary only accepts a redacted, user-confirmed text projection. */
export const CONSENT = 'self-2026-12-25';
export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_PAGES = 6;
export const MAX_TEXT = 10000;
export const MAX_BLOCKS = 180;
export const MAX_LINE = 500;
export const FIELD_TYPES = [
  'age',
  'origin',
  'birth',
  'gender',
  'marriage',
  'address',
  'photo',
] as const;
export type Field = (typeof FIELD_TYPES)[number];

export interface PageEvidence {
  chars: number;
  lines: number;
  small: number;
  columns: boolean;
}
export interface Block {
  id: number;
  page: number | null;
  text: string;
}
export interface ResumeDocument {
  format: 'pdf' | 'docx';
  pages: PageEvidence[] | null;
  paragraphs: number;
  tables: number;
  edited: boolean;
  flags: { type: Field; position: number }[];
  blocks: Block[];
}

export const errors = {
  LOGIN: [401, '请先登录，登录后可免费分析自己的简历。'],
  UNAVAILABLE: [503, '简历分析暂时不可用，请稍后再试。'],
  PAUSED: [503, '新分析暂未开放，已有报告仍可查看或删除。'],
  MISSING: [404, '报告不存在或已删除。'],
  INVALID: [422, '提交内容不符合要求，请重新选择简历并核对文字。'],
  SENSITIVE: [
    422,
    '仍检测到身份、联系方式或敏感内容，请删去相关文字后再提交。',
  ],
  SIZE: [413, '文字或文件过大，请精简后再分析。'],
  MEDIA: [415, '只接收在本机处理后的简历文字。'],
  FORBIDDEN: [403, '请从本站进入简历分析。'],
  CONFLICT: [409, '这次提交已处理。请查看历史，修改后再发起新分析。'],
  LIMIT: [
    429,
    '今天的分析次数已用完，北京时间明天可再试。已存报告可随时查看。',
  ],
  BUSY: [429, '已有分析进行中或请求过于频繁，请稍后查看历史。'],
  OUTPUT: [502, '模型未给出可核对的建议，未扣分析次数。请核对文字后手动重试。'],
  UPSTREAM: [502, '分析服务暂时没有返回结果，未扣分析次数。请稍后手动重试。'],
  TIMEOUT: [504, '分析超时，未扣分析次数。请先查看历史，再决定是否重试。'],
  UNCERTAIN: [503, '本次结果待确认，请先查看历史。系统不会自动重新分析。'],
} as const;
export type ErrorCode = keyof typeof errors;
export class ResumeError extends Error {
  constructor(readonly code: ErrorCode) {
    super(code);
  }
}
export function check(
  value: unknown,
  code: ErrorCode = 'INVALID'
): asserts value {
  if (!value) throw new ResumeError(code);
}
export function keys(value: any, names: string[], code: ErrorCode = 'INVALID') {
  check(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.keys(value).length === names.length &&
      names.every(k => Object.prototype.hasOwnProperty.call(value, k)),
    code
  );
}
export function integer(x: unknown, min: number, max: number): x is number {
  return typeof x === 'number' && Number.isInteger(x) && x >= min && x <= max;
}
export function validId(x: unknown): x is string {
  return (
    typeof x === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      x
    )
  );
}

// Recognise terms only on the spaced NFKC copy. The separator prevents
// adjacent labels joining up. Keep the original text for every other check.
function labelProbe(text: string) {
  // A literal network or street address makes the whole match ambiguous.
  if (
    /(?:\d{1,3}\.){3}\d{1,3}|(?:[\da-f]{1,4}:){2}|::[\da-f]|街道|小区|号楼|\b(?:street|avenue|road|lane|blvd)\b/i.test(
      text
    )
  )
    return text;
  // Require an operation or a cache directive with a clear end. In
  // particular, never exempt a field followed by an assignment or value.
  return text
    .replace(
      /(?<![\w-])ip(?:v[46])? *地址(?:解析|校验)(?= *(?:[,.。;!?、] *)?(?:$|并|增加|新增|补了|补充|完成))/gi,
      ' ; '
    )
    .replace(
      /(?<![\w-])(?:ip(?:v[46])? +address +(?:parsing|validation|resolution)|cache(?:-control)? +max-age +(?:rules?|directives?))(?= *(?:$|[.,;!?。] *$)|[,;]? +(?:and|or|with)\b)/gi,
      ' ; '
    );
}

// A second, fail-closed check, independent of the browser's redaction. Never echo a match.
export function sensitive(text: string): boolean {
  const normalized = text.normalize('NFKC');
  const s = normalized.replace(/[\s\u200b-\u200f\ufeff]/gu, '');
  const labels = labelProbe(normalized).replace(/[\p{Pd}_./·•、|]/gu, ' ');
  return (
    /(?:地址|住址|年龄|年纪)/.test(labels.replace(/\s/g, '')) ||
    /(?:^|[^a-z0-9])(?:a\s*g\s*e|a\s*d\s*d\s*r\s*e\s*s\s*s)(?![a-z])/i.test(
      labels
    ) ||
    /@|(?:https?|ftp|file|data|javascript):|www\.|(?:[a-z0-9_-]+\.)+(?:com|cn|net|org|io|me)\b/i.test(
      s
    ) ||
    /(?:\d[-().+]*){9,}|(?:^|\D)[EeGg]\d{8}(?:\D|$)|[0-9]{1,3}岁|(?:年龄|年纪|籍贯|户籍|祖籍|户口|生源地|出生|生日|婚姻|婚育|未婚|已婚|性别|民族|国籍|身份证|证件号|护照|姓名|名字|电话|手机号|微信号|住址|居住地|现居|常住地|所在地|联系方式|联系人|邮箱|邮编|政治面貌|社保|驾照|准考证|学号|我叫|个人照片|证件照|头像)/.test(
      s
    ) ||
    /(?:省|市|区|县).{1,16}(?:路|街道|小区|弄|号楼)|(?:路|街|巷)\d+号/.test(
      s
    ) ||
    /(?:^|[\s|,;])(?:name|born|dob|hometown|tel|phone|passport|e-?mail|weixin|wechat|gender|sex|nationality|mobile|date of birth|place of birth|birthplace|cell|contact|ssn|qq|id card)(?:\s*[:：=]|\s+|$)|(?:\d{1,3})\s*(?:years? old|y\/o)\b/i.test(
      normalized
    ) ||
    /\b\d{1,6}\s+[\w .-]+\s(?:st|street|ave|avenue|road|rd|lane|blvd)\b|(?:微信|手机)\s*[:：= ]|^(?:男|女|male|female)$/i.test(
      text
    ) ||
    /(?:密码|口令|验证码|银行卡|账号|access[_-]?key|api[_-]?key|secret|password|bearer|private[-_]?key|sk-[a-z0-9]{12})/i.test(
      s
    ) ||
    /[<>]|[\p{Cc}\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/u.test(text)
  );
}

// A label can resemble a name followed by a job. Only a complete title
// disambiguates it. Check extra names even below the header cut-off.
const targetField =
  /^(?:([\u3400-\u9fff·]{2,4}|[a-z]+ [a-z]+)[ |·丨/—–-]+)?(?:求职方向|求职意向|目标岗位|职业方向|desired +role\b)(?:[ :|·丨/—–=-]+|为)?(.+)$/i;
const chineseTitle =
  /(?:(?:Java|Python|Go|AI) *)?(?:前端|后端|全栈|软件|算法|运维|测试|数据(?:库)?)(?:开发|研发|测试)?(?:工程师|架构师|研究员|分析师|实习生)?|(?:Java|Python|Go|AI) *(?:开发|研发)?工程师|产品经理/i;
const englishTitle =
  /(?:(?:back[ -]?end|front[ -]?end|full[ -]?stack|software|Java|Python|Go|AI|QA|data|devops) +)?(?:engineer|developer|designer)|data scientist|product manager/i;

function nameInTarget(text: string): boolean | undefined {
  const match = targetField.exec(text);
  if (!match) return;
  const [, prefix, value] = match;
  if (prefix) return true;
  const title = chineseTitle.exec(value)?.[0] ?? englishTitle.exec(value)?.[0];
  if (title === value) return false;
  // Inspect a copy only. Ambiguous text still goes through the original checks.
  const rest = (title ? value.replace(title, '') : value)
    .replace(/[\s\p{P}|丨]+/gu, ' ')
    .trim();
  if (title && /^[\u3400-\u9fff]{2,5}$/.test(rest.replace(/ /g, '')))
    return true;
  if (/(?:^| )(?:[\u3400-\u9fff]{2,3}|[a-z]+ [a-z]+)(?: |$)/i.test(rest))
    return true;
}

function identifiableHeader(text: string, id: number): boolean {
  const risk = nameInTarget(text.normalize('NFKC'));
  if (risk !== undefined) return risk;
  if (
    id > 6 ||
    /^(?:项目[一二三四五六七八九十]|求职意向|个人简历|求职简历|项目实战|简要介绍|专业背景|校园经历|获奖情况|核心能力|个人信息|工作经验|教育经历|教育背景|项目经历|工作经历|实习经历|自我评价|技能清单|专业技能|个人简介|职业技能|基本信息|简历|项目|技能|项目经验|个人优势)$/.test(
      text
    )
  )
    return false;
  return (
    /^(?:[\u3400-\u9fff·]{2,4}|[A-Z][a-z]+ [A-Z][a-z]+)(?:[ |·｜丨/—–-]+|的)(?:个人简历|简历|应聘|求职|前端|后端|全栈|开发|研发|软件|测试|运维|产品|设计|数据|实习|应届|工程师|Java|Agent|AI|算法|Engineer|Developer|Designer|[|｜])/i.test(
      text
    ) ||
    /^[\u3400-\u9fff·]{2,5}$/.test(text.replace(/\s/g, '')) ||
    /^(?:[A-Z][a-z]+|[A-Z]+)(?: [A-Z][a-z]+| [A-Z]+){1,3}$/.test(text) ||
    /^(?:我叫|我是|本人是|简历[ ·-]|个人简历[ ·-])/.test(text)
  );
}

export function parseInput(body: any): {
  requestId: string;
  document: ResumeDocument;
} {
  keys(body, ['consent', 'requestId', 'document']);
  check(body.consent === CONSENT && validId(body.requestId));
  const doc: ResumeDocument = body.document;
  keys(doc, [
    'format',
    'pages',
    'paragraphs',
    'tables',
    'edited',
    'flags',
    'blocks',
  ]);
  check(
    typeof doc.edited === 'boolean' &&
      integer(doc.paragraphs, 1, 2000) &&
      integer(doc.tables, 0, 100)
  );
  if (doc.format === 'pdf') {
    check(
      Array.isArray(doc.pages) &&
        integer(doc.pages.length, 1, MAX_PAGES) &&
        doc.tables === 0
    );
    for (const p of doc.pages) {
      keys(p, ['chars', 'lines', 'small', 'columns']);
      check(
        integer(p.chars, 1, 20000) &&
          integer(p.lines, 1, Math.min(500, p.chars)) &&
          integer(p.small, 0, p.chars) &&
          typeof p.columns === 'boolean'
      );
    }
    check(doc.pages.reduce((n, p) => n + p.lines, 0) === doc.paragraphs);
  } else {
    check(doc.format === 'docx' && doc.pages === null);
  }
  check(Array.isArray(doc.flags) && doc.flags.length <= FIELD_TYPES.length);
  const seen = new Set<Field>();
  for (const f of doc.flags) {
    keys(f, ['type', 'position']);
    check(
      FIELD_TYPES.includes(f.type) &&
        !seen.has(f.type) &&
        integer(f.position, 1, doc.paragraphs)
    );
    seen.add(f.type);
  }
  check(Array.isArray(doc.blocks) && integer(doc.blocks.length, 1, MAX_BLOCKS));
  let length = 0,
    last = 0,
    page = 1;
  for (const block of doc.blocks) {
    keys(block, ['id', 'text', 'page']);
    check(
      integer(block.id, last + 1, doc.paragraphs) &&
        typeof block.text === 'string'
    );
    last = block.id;
    if (doc.pages) {
      let limit = doc.pages[0].lines,
        n = 1;
      while (limit < block.id && n < doc.pages.length)
        limit += doc.pages[n++].lines;
      check(block.page === n && n >= page);
      page = n;
    } else check(block.page === null);
    check(
      block.text === block.text.trim() &&
        integer(block.text.length, 1, MAX_LINE)
    );
    check(
      !sensitive(block.text) && !identifiableHeader(block.text, block.id),
      'SENSITIVE'
    );
    length += block.text.length;
  }
  check(length <= MAX_TEXT, 'SIZE');
  // A contact number or credential can wrap across two lines of a PDF.
  const joined = doc.blocks
    .map(b => b.text)
    .join('')
    .normalize('NFKC')
    .replace(/\s/g, '');
  check(
    !/(?:\d[-().+]*){9,}|(?:access|api|private)[_-]?key|password|bearer|sk-[a-z\d]{12}/i.test(
      joined
    ),
    'SENSITIVE'
  );
  check(
    doc.blocks
      .map(b => b.text)
      .join('')
      .replace(/[^\p{L}\p{N}]/gu, '').length >= 35
  );
  return { requestId: body.requestId, document: doc };
}
