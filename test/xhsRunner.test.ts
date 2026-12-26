import * as assert from 'assert';
import { tmpdir } from 'os';
import * as fs from 'fs/promises';
import { join } from 'path';
import { spawn } from 'child_process';
import { once } from 'events';
import { sha } from '../src/service/xhsDrafts/model';
import { fixture } from './xhsDrafts.fixture';

const { shanghaiDay, client } = require('../scripts/xhs-daily.cjs');
const { locked, readState } = require('../scripts/xhs-private.cjs');
const { orderedQuestions } = require('../scripts/xhs-sources.cjs');
const { step } = require('../scripts/xhs-library.cjs');

const expectReason = (reason: string) => (error: any) =>
  error.reason === reason;
describe('本地成品任务 / 失败关闭与断点', function () {
  this.timeout(15000);
  // The standard CI entry runs tsc --noEmit, then ts-node/Mocha without dist.
  // Use the exact production codec's source implementation in this module only.
  // The real CLI continues to require its compiled codec and doctor checks it.
  const nativeModule = require.cache[require.resolve('../scripts/xhs-native.cjs')]!;
  const originalRequire = nativeModule.require;
  before(() => {
    nativeModule.require = function (id: string) {
      if (id === '../dist/service/xhsDrafts/codec') {
        return require('../src/service/xhsDrafts/codec');
      }
      return originalRequire.call(this, id);
    };
  });
  after(() => { nativeModule.require = originalRequire; });
  let home: string,
    directory: string,
    day: string,
    source: string,
    sourceHash: string,
    slot: string,
    api: any,
    post: any;
  const channel = 'interview';
  beforeEach(async () => {
    home = await fs.realpath(
      await fs.mkdtemp(join(tmpdir(), 'daily-fixture-'))
    );
    directory = join(home, 'job');
    day = shanghaiDay();
    slot = join(directory, day, channel);
    source = join(
      home,
      '.data-collector/reports/nowcoder-daily-content/2020-01-01/session-1/batch-1/abc.source.actual.private.json'
    );
    const url = 'https://www.nowcoder.com/discuss/1234';
    const document = {
      title: '示例-后端-一面',
      source: 'nowcoder',
      kind: 'post',
      canonicalUrl: url,
      publishedAt: '2020-01-01T12:00:00Z',
      html: '<ol><li>自我介绍</li><li>介绍项目</li></ol>',
      text: '本地单元测试',
    };
    const text = JSON.stringify({ document });
    sourceHash = sha(text);
    await fs.mkdir(join(source, '..'), { recursive: true });
    await fs.writeFile(source, text);
    await fs.mkdir(directory, { mode: 0o700 });
    const row = {
      channel,
      url,
      source,
      sourceHash,
      role: '后端',
      company: '示例',
      round: '一面',
      count: 2,
    };
    await fs.writeFile(
      join(directory, 'sources.json'),
      JSON.stringify({ version: 1, rows: [row] })
    );
    post = {
      sourceHash,
      channel,
      checked: true,
      copyPolicy: 'direct-v2',
      title: '示例后端一面',
      intro: '示例后端一面。项目取舍问得挺细，准备时别只背术语。',
      discussion: '你们面后端也会被追问项目取舍吗？',
      questions: ['自我介绍。', '介绍项目。'],
      tags: ['面经'],
      prompts: ['fixture-only'],
    };
    api = fixture().api;
  });
  afterEach(async () => {
    if (home) await fs.rm(home, { recursive: true, force: true });
  });
  const run = (action = 'run', input = {}, options = {}) =>
    step({
      directory,
      day,
      channel,
      home,
      generated: join(home, 'generated_images'),
      action,
      input,
      api,
      thread: 'test-id',
      ...options,
    });

  it('新稿直接场次开头、独立读者问句和原序题组实际冻结', async () => {
    await assert.rejects(run('plan', { ...post, copyPolicy: undefined }), expectReason('context'));
    await assert.rejects(run('plan', { ...post, copyPolicy: 'editorial-v1' }), expectReason('context'));
    await assert.rejects(run('plan', { ...post, intro: '看完这场示例后端一面，我有点感慨。' }), expectReason('context'));
    await assert.rejects(run('plan', { ...post, title: '看完这场示例后端一面，我有点感慨' }), expectReason('context'));
    await assert.rejects(run('plan', { ...post, intro: '示例后端一面。看完这场示例后端一面，我有点感慨。' }), expectReason('context'));
    await assert.rejects(run('plan', { ...post, intro: '示例后端一面，原序问题如下。\n\n看完这场示例后端一面，我有点感慨。' }), expectReason('context'));
    await assert.rejects(run('plan', { ...post, intro: '刚面完示例后端一面，被问懵了，项目取舍问得特别细。' }), expectReason('context'));
    await assert.rejects(run('plan', { ...post, intro: '昨天去面试了示例后端一面，项目取舍问得特别细。' }), expectReason('context'));
    await assert.rejects(run('plan', { ...post, intro: '示例后端一面，刚面完，被问懵了，项目取舍问得特别细。' }), expectReason('context'));
    await assert.rejects(run('plan', { ...post, intro: '看完这场示例后端一面，有点感慨，项目取舍问得挺细。' }), expectReason('context'));
    await assert.rejects(run('plan', { ...post, intro: '示例后端一面，读完这场面试，我有点感慨，项目取舍问得挺细。' }), expectReason('context'));
    await assert.rejects(run('plan', { ...post, intro: '整理自候选人自述。' }), expectReason('context'));
    await assert.rejects(run('plan', { ...post, intro: '示例后端一面，我昨天面了该岗。' }), expectReason('context'));
    await assert.rejects(run('plan', { ...post, intro: '我刚面完示例后端一面，被问懵了。' }), expectReason('context'));
    await assert.rejects(run('plan', { ...post, intro: '这场示例后端一面 Agent 问得还挺细的。我把题目按顺序放在下面了。' }), expectReason('context'));
    await assert.rejects(run('plan', { ...post, discussion: '你被问到项目吗？你怎么准备的？' }), expectReason('context'));
    await assert.rejects(run('plan', { ...post, title:'面后端也问项目取舍？', intro: '我觉得项目取舍值得聊。\n\n这是示例后端一面。' }), expectReason('context'));
    await assert.rejects(run('plan', { ...post, discussion: '3、额外题？' }), expectReason('context'));
    await assert.rejects(run('plan', { ...post, discussion: '一、额外题？' }), expectReason('context'));
    await assert.rejects(run('plan', { ...post, questions: ['自我介绍。', '介绍项目。答案：略'] }), expectReason('coverage'));
    const ready = await run('plan', { ...post, title: '面后端也问项目取舍？' });
    assert.equal(ready.stage, 'render');
    const manifest = await readState(join(slot, 'manifest.json'));
    assert.equal(manifest.body, post.intro + '\n\n1、自我介绍。\n2、介绍项目。\n\n' + post.discussion);
    assert.equal(manifest.source.interview.presentation.style, 'direct-v2');
    assert.equal(manifest.source.interview.presentation.introHash, sha(post.intro));
    assert.equal(manifest.source.interview.presentation.discussionHash, sha(post.discussion));
    assert.deepStrictEqual(manifest.source.interview.anchors.map(a => a[1]), post.questions.map(sha));
  });
  it('新版直接短首段可自然收束，空白仍明确拒绝', async () => {
    await assert.rejects(run('plan', { ...post, intro: '' }), expectReason('context'));
    await assert.rejects(run('plan', { ...post, intro: '   ' }), expectReason('context'));
    const shortIntro = '示例后端一面。项目问得细。';
    assert.ok(shortIntro.length < 20);
    const planned = await run('plan', { ...post, intro: shortIntro, discussion: undefined });
    assert.equal(planned.stage, 'render');
    const manifest = await readState(join(slot, 'manifest.json'));
    assert.equal(manifest.body, shortIntro + '\n\n1、自我介绍。\n2、介绍项目。');
  });
  it('北京时区跨天、原序列表和分段问法保留任务，拒绝编号缺口', () => {
    assert.strictEqual(
      shanghaiDay(new Date('2020-12-31T15:59:59Z')),
      '2020-12-31'
    );
    assert.strictEqual(
      shanghaiDay(new Date('2020-12-31T16:00:00Z')),
      '2021-01-01'
    );
    assert.deepStrictEqual(
      orderedQuestions('背景<br>1. 检查A<br/>2. 检查B<br>#末尾'),
      ['检查A', '检查B']
    );
    assert.deepStrictEqual(
      orderedQuestions(
        '2020.01.01<br/>一、主题<br>301、302 如何选择？<br>二、算法<br>编程任务'
      ),
      ['301、302 如何选择？', '编程任务']
    );
    assert.throws(
      () => orderedQuestions('1. 检查A<br/>3. 检查B'),
      expectReason('structure')
    );
    assert.throws(
      () => orderedQuestions('只有一段回答'),
      expectReason('structure')
    );
  });
  it('日槽先读已有结果，无本地稿也不重新生产；保护稿不进入写入路径', async () => {
    const calls = [];
    const seen = async (route, data) => {
      calls.push([route, data.action]);
      return { ready: true, revision: 9 };
    };
    assert.strictEqual((await run('run', {}, { api: seen })).stage, 'kept');
    assert.deepStrictEqual(calls, [
      ['detail', undefined],
      ['command', 'verify'],
    ]);
    for (const row of [
      { protected: true },
      { status: 'published' },
      { reviewed: {} },
      { origin: 'manual' },
      { hasCopy: true, edition: false },
    ]) {
      const read = async route => {
        assert.strictEqual(route, 'detail');
        return row;
      };
      assert.strictEqual(
        (await run('render', {}, { api: read })).stage,
        'protected'
      );
    }
    assert.strictEqual(await readState(join(slot, 'manifest.json')), null);
    await assert.rejects(
      run('run', {}, { day: '2000-01-01' }),
      expectReason('scope')
    );
  });
  it('选材只用经复核的快照，重复来源、错位删题和私有提示在出图前停止', async () => {
    const selected = await run();
    assert.strictEqual(selected.stage, 'compose');
    assert.ok(!(await fs.readFile(selected.file, 'utf8')).includes('nowcoder'));
    await assert.rejects(
      run('plan', { ...post, sourceHash: sha('other') }),
      expectReason('unapproved_source')
    );
    await assert.rejects(
      run('plan', { ...post, questions: ['只有一题'] }),
      expectReason('coverage')
    );
    await assert.rejects(
      run('plan', { ...post, prompts: ['https://private.invalid'] }),
      expectReason('prompt')
    );
    await assert.rejects(
      run('plan', { ...post, checked: false }),
      expectReason('approval')
    );
    await fs.appendFile(source, ' ');
    await assert.rejects(run('plan', post), expectReason('source_changed'));
    const prior = join(directory, '2000-12-31', channel);
    await fs.mkdir(prior, { recursive: true });
    await fs.writeFile(
      join(prior, 'manifest.json'),
      JSON.stringify({ source: { sourceHash } })
    );
    await assert.rejects(run(), expectReason('source_exhausted'));
    assert.strictEqual(await readState(join(slot, 'manifest.json')), null);
  });
  it('失去已核验档案时只记来源失败，不产生计划或重复版本', async () => {
    await fs.unlink(source);
    for (let i = 0; i < 2; i++) {
      await assert.rejects(run(), expectReason('source_changed'));
    }
    const row = await api('detail', { day, channel, slot: 1 });
    assert.strictEqual(row.failureCode, 'source');
    assert.strictEqual(row.revision, 1);
    assert.ok(!row.ready && !row.hasCopy);
    assert.strictEqual(await readState(join(slot, 'manifest.json')), null);
  });
  it('原生回执先在本地匹配，不依赖过期授权，也不跳过提交时鉴权', async () => {
    await run('plan', post);
    const { attempt } = await run('render');
    let calls = 0;
    const offline = {
      api: async () => {
        calls++;
        throw Object.assign(Error('expired'), { status: 401 });
      },
    };
    await assert.rejects(
      run('capture', { attempt: 'other' }, offline),
      expectReason('ticket')
    );
    await assert.rejects(
      run('capture', { attempt, file: source }, offline),
      expectReason('native_path')
    );
    assert.strictEqual(calls, 0);
    await assert.rejects(
      run('accept', {}, offline),
      (e: any) => e.status === 401
    );
    assert.strictEqual(calls, 1);
    assert.strictEqual((await run()).stage, 'reconcile');
  });
  it('预先落盘一次性调用记录，并发仅放行一次；结果未知要核对，不自动重试', async () => {
    assert.strictEqual((await run('plan', post)).stage, 'render');
    const attempts = await Promise.allSettled([run('render'), run('render')]);
    const outputs = attempts.filter(
      (x: any) => x.status === 'fulfilled'
    ) as any[];
    assert.strictEqual(outputs.length, 1);
    const ticket = outputs[0].value;
    assert.strictEqual(ticket.stage, 'native');
    const manifest = await readState(join(slot, 'manifest.json'));
    const attempt = manifest.pages[0].attempts[0];
    assert.ok(
      attempt.pending &&
        attempt.id === ticket.attempt &&
        attempt.promptHash === sha(ticket.prompt)
    );
    assert.strictEqual(attempt.model, null);
    assert.strictEqual((await run()).stage, 'reconcile');
    await assert.rejects(run('render'), expectReason('do_not_regenerate'));
    await assert.rejects(
      run('capture', { attempt: ticket.attempt, file: source }),
      expectReason('native_path')
    );
    await assert.rejects(
      run('unavailable', { attempt: 'wrong' }),
      expectReason('ticket')
    );
    await assert.rejects(
      run('unavailable', { attempt: ticket.attempt }),
      expectReason('image_unavailable')
    );
    const failed = await api('detail', { day, channel, slot: 1 });
    assert.ok(
      failed.failureCode === 'image' && !failed.ready && !failed.hasCopy
    );
    assert.strictEqual((await run()).stage, 'incomplete');
    await assert.rejects(
      run('retry', { attempt: ticket.attempt }),
      expectReason('do_not_regenerate')
    );
    const retry = await run('retry', {
      attempt: ticket.attempt,
      confirmedNoImage: true,
      toolAvailable: true,
    });
    assert.notStrictEqual(retry.attempt, ticket.attempt);
    await assert.rejects(
      run('unavailable', { attempt: retry.attempt }),
      expectReason('image_unavailable')
    );
    await assert.rejects(
      run('retry', {
        attempt: retry.attempt,
        confirmedNoImage: true,
        toolAvailable: true,
      }),
      expectReason('do_not_regenerate')
    );
    assert.strictEqual(
      (await api('detail', { day, channel, slot: 1 })).revision,
      failed.revision
    );
    assert.ok(
      !(await fs.readFile(join(slot, 'events.jsonl'), 'utf8')).includes(
        'fixture-only'
      )
    );
  });
  it('扁平原生回执必须来自本次尝试、精确路径和真实哈希，旧图及其他线程拒绝', async () => {
    const flat = join(home, 'native-flat');
    await fs.mkdir(flat);
    const receiptName = 'exec-69837c55-3381-4dc8-ac31-19304ed67663.png';
    const oldName = 'exec-09e99d75-1ac3-470a-a339-7e0adff59146.png';
    const file = join(flat, receiptName);
    const prior = join(flat, oldName);
    const png = require('pngjs').PNG.sync.write({
      width: 720, height: 960, data: Buffer.alloc(720 * 960 * 4, 126),
    });
    await fs.writeFile(prior, png);
    const opts = { flatGenerated: flat, api: async (route, data) => {
      const result = await api(route, data);
      return route === 'image' ? result.bytes : result;
    } };
    await run('plan', post, opts);
    const { attempt } = await run('render', {}, opts);
    const hint = (f: string) => `Generated images are saved to ${flat} as ${f} by default.`;
    const receipt = (f: string) => ({ attempt, file: f, outputHint: hint(f), sha256: sha(png) });
    await fs.writeFile(file, png);
    await fs.utimes(prior, new Date(), new Date());
    await assert.rejects(run('capture', receipt(prior), opts), expectReason('native_path'));
    await assert.rejects(run('capture', receipt(file), { ...opts, thread: 'other-thread' }), expectReason('native_path'));
    await assert.rejects(run('capture', { ...receipt(file), sha256: sha('wrong') }, opts), expectReason('native_receipt'));
    await assert.rejects(run('capture', { ...receipt(file), outputHint: hint(prior) }, opts), expectReason('native_receipt'));
    await assert.rejects(run('capture', { attempt, file }, opts), expectReason('native_receipt'));
    const symlink = join(flat, 'exec-00112233-4455-6677-8899-aabbccddeeff.png');
    await fs.symlink(file, symlink);
    await assert.rejects(run('capture', receipt(symlink), opts), expectReason('path'));
    const hardlink = join(flat, 'exec-00112233-4455-6677-8899-aabbccddeeee.png');
    await fs.link(file, hardlink);
    await assert.rejects(run('capture', receipt(hardlink), opts), expectReason('file'));
    await fs.unlink(hardlink);
    const captured = await run('capture', receipt(file), opts);
    assert.equal(captured.stage, 'inspect');
    assert.equal(captured.sha256, sha(png));
    assert.equal((await run('run', {}, opts)).stage, 'inspect');
    await assert.rejects(run('capture', receipt(file), opts), expectReason('ticket'));
    await assert.rejects(run('render', {}, opts), expectReason('do_not_regenerate'));
    const accepted = await run('accept', {
      attempt, sha256: sha(png), pixels: true, text: true, privacy: true,
    }, opts);
    assert.equal(accepted.stage, 'commit');
    const done = await run('run', {}, opts);
    assert.equal(done.stage, 'ready');
    const again = await run('run', {}, opts);
    assert.equal(again.stage, 'kept');
    assert.equal(again.revision, done.revision);
  });
  it('原先线程子目录的原生回执保持兼容', async () => {
    const generated = join(home, 'generated_images');
    const owner = join(generated, 'test-id');
    await fs.mkdir(owner, { recursive: true });
    await run('plan', post);
    const { attempt } = await run('render');
    const file = join(owner, 'exec-988cce8c-dfcf-4601-8e3d-e3c59ecabdbd.png');
    const png = require('pngjs').PNG.sync.write({
      width: 720, height: 960, data: Buffer.alloc(720 * 960 * 4, 126),
    });
    await fs.writeFile(file, png);
    const captured = await run('capture', { attempt, file });
    assert.equal(captured.stage, 'inspect');
    assert.equal(captured.sha256, sha(png));
  });

  it('同目录跨进程互斥，强杀持锁进程后内核自动释放', async () => {
    const child = spawn(
      process.execPath,
      [
        '-e',
        `require(process.argv[1]).locked(process.argv[2],async()=>{
       process.stdout.write('locked'); await new Promise(()=>setInterval(()=>{},10000))
    })`,
        require.resolve('../scripts/xhs-private.cjs'),
        slot,
      ],
      { env: {}, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    const exited = once(child, 'exit');
    try {
      const response = await Promise.race([
        once(child.stdout!, 'data'),
        exited,
      ]);
      assert.strictEqual(String(response[0]), 'locked');
      await assert.rejects(
        locked(slot, () => true),
        expectReason('busy')
      );
    } finally {
      child.kill('SIGKILL');
      await exited;
    }
    assert.strictEqual(await locked(slot, () => true), true);
  });
  it('跨目录链接、计划篡改、普通 404 和鉴权失败不会启动生成', async () => {
    await run('plan', post);
    const file = join(slot, 'manifest.json');
    const manifest = await readState(file);
    manifest.pages[0].prompt = 'changed';
    await fs.writeFile(file, JSON.stringify(manifest));
    await assert.rejects(run('render'), expectReason('frozen'));
    const link = join(home, 'link');
    await fs.symlink(directory, link);
    await assert.rejects(
      run('run', {}, { directory: link }),
      expectReason('private_directory')
    );
    const fetch0 = global.fetch;
    try {
      global.fetch = async () =>
        new Response('route not found', { status: 404 });
      await assert.rejects(
        client('http://127.0.0.1:8000', 'fixture')('detail', {}),
        { status: 404 }
      );
      global.fetch = async () =>
        new Response('session expired', { status: 401 });
      await assert.rejects(
        run('run', {}, { api: client('http://127.0.0.1:8000', 'fixture') }),
        { status: 401 }
      );
    } finally {
      global.fetch = fetch0;
    }
  });
});
