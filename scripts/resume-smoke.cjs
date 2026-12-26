// One opt-in request. Never read a file, take text arguments or print the provider body.
const {
  configuredKey,
  deepSeek,
  MODEL,
} = require('../dist/service/resume/client');
const {
  parseInput,
  CONSENT,
  ResumeError,
} = require('../dist/service/resume/input');
const {
  PROMPT_VERSION,
  evidenceUnits,
  modelInput,
} = require('../dist/service/resume/prompt');
const { buildReport } = require('../dist/service/resume/report');
const { randomUUID } = require('node:crypto');

async function smoke() {
  const apiKey = configuredKey(process.env);
  if (
    !apiKey ||
    process.argv.length !== 3 ||
    process.argv[2] !== '--send-synthetic'
  ) {
    return {
      status: 'skipped',
      reason: !apiKey
        ? 'NO_OFFICIAL_CONFIGURATION'
        : 'EXPLICIT_OPT_IN_REQUIRED',
      calls: 0,
    };
  }
  const lines = [
    '自我评价：学习能力强，善于团队协作',
    '项目一：课程资料离线检索',
    '任务是排查测试环境中检索列表翻页慢的原因',
    '协助整理慢查询样本，检查索引配置，编写分页回归用例',
    '在本地测试集复核空查询和重复记录，整理错误类型供课程小组复查',
    '技能清单：TypeScript、SQL、Redis',
  ];
  const { document } = parseInput({
    requestId: randomUUID(),
    consent: CONSENT,
    document: {
      format: 'docx',
      pages: null,
      tables: 0,
      paragraphs: lines.length,
      edited: false,
      flags: [],
      blocks: lines.map((text, i) => ({ id: i + 1, page: null, text })),
    },
  });
  const units = evidenceUnits(document);
  const { selection, meta } = await deepSeek(apiKey)(
    modelInput(document, units),
    units,
    new AbortController().signal
  );
  const { preview, full } = buildReport(document, selection, units);
  return {
    status: 'validated',
    calls: 1,
    alias: MODEL,
    returnedModel: meta.model,
    explicitRevision: /v4\.1-flash-1214$/i.test(meta.model),
    fingerprintProvided: !!meta.fingerprint,
    inputTokens: meta.inputTokens,
    outputTokens: meta.outputTokens,
    durationMs: meta.durationMs,
    promptVersion: PROMPT_VERSION,
    previewEdits: preview.edits.length,
    fullEdits: full.edits.length,
    hasProject: full.projects.length > 0,
  };
}
smoke()
  .then(meta => process.stdout.write(JSON.stringify(meta) + '\n'))
  .catch(error => {
    process.stderr.write(
      JSON.stringify({
        status: 'failed',
        code: error instanceof ResumeError ? error.code : 'UNAVAILABLE',
      }) + '\n'
    );
    process.exitCode = 1;
  });
