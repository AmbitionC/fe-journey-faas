import * as assert from 'assert';
import {
  runSandboxJudge,
  sandboxJudgeConfigured,
  supportsSandboxJudge,
  testResultsForStorage,
  toJudgeResult,
} from '../src/service/algorithm/sandboxJudge';

const cases = [
  { input: '[2,7,11,15]\n9', expectedOutput: '[0,1]\n' },
  { input: '[3,2,4]\n6', expectedOutput: '[1,2]' },
];

describe('algorithm sandboxJudge', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env.ALGO_JUDGE_URL = saved.ALGO_JUDGE_URL;
    process.env.ALGO_JUDGE_TOKEN = saved.ALGO_JUDGE_TOKEN;
    if (saved.ALGO_JUDGE_URL === undefined) delete process.env.ALGO_JUDGE_URL;
    if (saved.ALGO_JUDGE_TOKEN === undefined) delete process.env.ALGO_JUDGE_TOKEN;
  });

  it('只接 C / C++ / Java / Python；JS/TS 仍在浏览器里跑', () => {
    for (const l of ['c', 'cpp', 'java', 'python']) assert.ok(supportsSandboxJudge(l));
    for (const l of ['javascript', 'typescript', 'rust']) assert.ok(!supportsSandboxJudge(l));
  });

  it('地址和令牌缺一个就算没开通', () => {
    delete process.env.ALGO_JUDGE_URL;
    process.env.ALGO_JUDGE_TOKEN = 't';
    assert.ok(!sandboxJudgeConfigured());
    process.env.ALGO_JUDGE_URL = 'https://judge.example';
    assert.ok(sandboxJudgeConfigured());
  });

  it('全部通过判 accepted，运行时间累加、内存取最大', () => {
    const r = toJudgeResult(cases, {
      results: [
        { actualOutput: '[0,1]', passed: true, runtime: 3, memory: 1200 },
        { actualOutput: '[1,2]', passed: true, runtime: 4, memory: 900 },
      ],
    });
    assert.strictEqual(r.status, 'accepted');
    assert.ok(r.allPassed);
    assert.strictEqual(r.totalRuntime, 7);
    assert.strictEqual(r.maxMemory, 1200);
    assert.strictEqual(r.results[0].expectedOutput, '[0,1]');
    assert.strictEqual(r.results[0].input, cases[0].input);
  });

  it('编译错误、答案错误、超时、运行错误分别归类', () => {
    const ce = toJudgeResult(cases, { compileError: "main.cpp:1: error: 'x' was not declared", results: [] });
    assert.strictEqual(ce.status, 'compile_error');
    assert.match(ce.results[0].error!, /编译错误/);

    const wa = toJudgeResult(cases, {
      results: [{ actualOutput: '[0,2]', passed: false, error: null }, { actualOutput: '[1,2]', passed: true }],
    });
    assert.strictEqual(wa.status, 'wrong_answer');

    const tle = toJudgeResult(cases, {
      results: [{ actualOutput: '', passed: false, error: '运行超时（超过 2000 ms）', timedOut: true }],
    });
    assert.strictEqual(tle.status, 'time_limit_exceeded');

    const re = toJudgeResult(cases, {
      results: [{ actualOutput: '', passed: false, error: '段错误（SIGSEGV）' }],
    });
    assert.strictEqual(re.status, 'runtime_error');
    assert.ok(!re.allPassed);
  });

  it('总时长到顶、剩下的用例没跑：不能算通过', () => {
    const r = toJudgeResult(cases, {
      results: [{ actualOutput: '[0,1]', passed: true }],
      truncated: true,
    });
    assert.strictEqual(r.status, 'time_limit_exceeded');
    assert.ok(!r.allPassed);
    assert.strictEqual(r.results.length, 2);
    assert.match(r.results[1].error!, /没有运行/);
  });

  it('带令牌调用判题函数，网络失败和非 2xx 给出能看懂的报错', async () => {
    process.env.ALGO_JUDGE_URL = 'https://judge.example/';
    process.env.ALGO_JUDGE_TOKEN = 'tok';
    let seen: any = null;
    const ok = await runSandboxJudge('cpp', 'int main(){}', cases, async (url, init) => {
      seen = { url, init };
      return {
        ok: true,
        status: 200,
        json: async () => ({ results: [{ passed: true, actualOutput: '[0,1]' }, { passed: true, actualOutput: '[1,2]' }] }),
      };
    });
    assert.strictEqual(ok.status, 'accepted');
    assert.strictEqual(seen.url, 'https://judge.example/judge');
    assert.strictEqual(seen.init.headers['x-judge-token'], 'tok');
    assert.deepStrictEqual(JSON.parse(seen.init.body).cases, cases);

    await assert.rejects(
      runSandboxJudge('cpp', 'x', cases, async () => ({ ok: false, status: 502, json: async () => ({}) })),
      /暂时不可用（502）/
    );
    await assert.rejects(
      runSandboxJudge('cpp', 'x', cases, async () => {
        throw Object.assign(new Error('t'), { name: 'TimeoutError' });
      }),
      /判题超时/
    );
    await assert.rejects(
      runSandboxJudge('cpp', 'x', cases, async () => {
        throw new Error('ECONNREFUSED');
      }),
      /连不上/
    );
  });

  it('存库的用例结果压到 TEXT 列放得下', () => {
    const big = Array.from({ length: 100 }, () => ({
      input: 'x'.repeat(5000),
      expectedOutput: 'y'.repeat(5000),
      actualOutput: '中'.repeat(10000),
      passed: false,
      error: null,
    }));
    const json = testResultsForStorage(big);
    assert.ok(Buffer.byteLength(json) <= 60000);
    assert.strictEqual(JSON.parse(json).length, 100);
    const small = [{ input: '1', expectedOutput: '2', actualOutput: '2', passed: true }];
    assert.strictEqual(testResultsForStorage(small), JSON.stringify(small));
  });
});
