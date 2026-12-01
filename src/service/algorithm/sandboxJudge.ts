/**
 * 调用独立判题函数 algo-judge（runner/algo-judge，见 s.yaml algoJudge）：C / C++ / Java / Python
 * 在那边编译运行，主函数只发请求、等结果，不跑任何用户代码，所以不会拖慢其他接口。
 * 地址 / 令牌由 deploy.yml 部署判题函数并冒烟通过后注入；缺任一则视为未开通。
 */

export const SANDBOX_JUDGE_LANGUAGES = ['c', 'cpp', 'java', 'python'];

/** 每个用例的 CPU 时间上限（毫秒） */
const TIME_LIMIT_MS = 2000;
/** 主函数最多等判题函数多久：判题函数自己 40 秒后停止跑剩下的用例，这里再留出冷启动的余量 */
const REQUEST_TIMEOUT_MS = 55000;

export function sandboxJudgeConfigured(): boolean {
  return !!(process.env.ALGO_JUDGE_URL && process.env.ALGO_JUDGE_TOKEN);
}

export function supportsSandboxJudge(language: string): boolean {
  return SANDBOX_JUDGE_LANGUAGES.includes(language);
}

export interface JudgeCase {
  input: string;
  expectedOutput: string;
}

export interface SandboxCaseResult {
  input: string;
  expectedOutput: string;
  actualOutput: string;
  debugOutput: string | null;
  passed: boolean;
  runtime: number | null;
  memory: number | null;
  error: string | null;
}

export interface SandboxJudgeResult {
  allPassed: boolean;
  results: SandboxCaseResult[];
  totalRuntime: number;
  maxMemory: number;
  status: 'accepted' | 'wrong_answer' | 'time_limit_exceeded' | 'runtime_error' | 'compile_error';
}

type FetchLike = (url: string, init: any) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>;

/** 把判题函数的原始返回整理成提交记录用的结构。导出给单测用。 */
export function toJudgeResult(cases: JudgeCase[], raw: any): SandboxJudgeResult {
  if (raw?.compileError) {
    return {
      allPassed: false,
      results: [
        {
          input: cases[0]?.input ?? '',
          expectedOutput: (cases[0]?.expectedOutput ?? '').trim(),
          actualOutput: '',
          debugOutput: null,
          passed: false,
          runtime: null,
          memory: null,
          error: `编译错误：\n${String(raw.compileError)}`,
        },
      ],
      totalRuntime: 0,
      maxMemory: 0,
      status: 'compile_error',
    };
  }
  const rawResults: any[] = Array.isArray(raw?.results) ? raw.results : [];
  const results: SandboxCaseResult[] = rawResults.slice(0, cases.length).map((r, i) => ({
    input: cases[i].input,
    expectedOutput: String(cases[i].expectedOutput ?? '').trim(),
    actualOutput: String(r?.actualOutput ?? ''),
    debugOutput: r?.debugOutput ? String(r.debugOutput) : null,
    passed: r?.passed === true,
    runtime: Number.isFinite(Number(r?.runtime)) ? Number(r.runtime) : null,
    memory: Number.isFinite(Number(r?.memory)) ? Number(r.memory) : null,
    error: r?.error ? String(r.error) : null,
  }));
  const totalRuntime = Math.round(results.reduce((s, r) => s + (r.runtime || 0), 0));
  const maxMemory = results.reduce((m, r) => Math.max(m, r.memory || 0), 0);

  const failed = results.find(r => !r.passed);
  let status: SandboxJudgeResult['status'] = 'accepted';
  if (failed) {
    if (!failed.error) status = 'wrong_answer';
    else if (rawResults[results.indexOf(failed)]?.timedOut) status = 'time_limit_exceeded';
    else status = 'runtime_error';
  } else if (results.length < cases.length) {
    // 全部跑过的都对，但总时长到顶、剩下的没跑
    status = 'time_limit_exceeded';
    results.push({
      input: cases[results.length].input,
      expectedOutput: String(cases[results.length].expectedOutput ?? '').trim(),
      actualOutput: '',
      debugOutput: null,
      passed: false,
      runtime: null,
      memory: null,
      error: `整体运行时间超过上限，剩下 ${cases.length - results.length} 个用例没有运行`,
    });
  }
  return { allPassed: status === 'accepted', results, totalRuntime, maxMemory, status };
}

/** 网络失败、超时、判题函数返回非 2xx 时抛错（消息可以直接给用户看）。 */
export async function runSandboxJudge(
  language: string,
  code: string,
  cases: JudgeCase[],
  fetchImpl: FetchLike = fetch as any
): Promise<SandboxJudgeResult> {
  if (!sandboxJudgeConfigured()) throw new Error('判题服务暂未开通');
  const url = String(process.env.ALGO_JUDGE_URL).replace(/\/+$/, '') + '/judge';
  let resp: Awaited<ReturnType<FetchLike>>;
  try {
    resp = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-judge-token': String(process.env.ALGO_JUDGE_TOKEN),
      },
      body: JSON.stringify({ language, code, cases, timeLimitMs: TIME_LIMIT_MS }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (e) {
    const name = (e as Error)?.name;
    throw new Error(
      name === 'TimeoutError' || name === 'AbortError'
        ? '判题超时，请稍后再试'
        : '判题服务暂时连不上，请稍后再试'
    );
  }
  if (!resp.ok) {
    if (resp.status === 400) throw new Error('代码或用例超出判题限制（代码最长 64KB）');
    throw new Error(`判题服务暂时不可用（${resp.status}），请稍后再试`);
  }
  return toJudgeResult(cases, await resp.json());
}

/** testResults 列是 TEXT（最多 65535 字节）：存库前把各用例的长文本逐步截短到放得下。返回 JSON 字符串。 */
export function testResultsForStorage(results: any[], maxBytes = 60000): string {
  let cap = 4000;
  for (;;) {
    const cut = (v: any) =>
      typeof v === 'string' && v.length > cap ? v.slice(0, cap) + '…' : v;
    const json = JSON.stringify(
      results.map(r => ({
        ...r,
        input: cut(r?.input),
        expectedOutput: cut(r?.expectedOutput),
        actualOutput: cut(r?.actualOutput),
        debugOutput: cut(r?.debugOutput),
        error: cut(r?.error),
      }))
    );
    if (Buffer.byteLength(json) <= maxBytes || cap <= 20) return json;
    cap = Math.floor(cap / 2);
  }
}
