import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as path from 'path';
import { tmpdir } from 'os';
import { XhsDraftHTTPService } from '../src/function/xhsDrafts';
import { imageBytes, cleanImage, prepareImage } from '../src/service/xhsDrafts/assets';
import { scopeOf, sha } from '../src/service/xhsDrafts/model';
import { content, fixture, image, plan, scope, source } from './xhsDrafts.fixture';
const { runDaily, shanghaiDay, client: makeClient, fromDirectory } = require('../scripts/xhs-daily.cjs');

const images = [image(1), image(2)];
const manual = { ...content, revision: 0, action: 'save', imageIds: [] };
const daily = { ...content, action: 'daily', hashes: images.map(sha) };
const previewDigests = images.map(b => sha(cleanImage(b, 'fixture').bytes));
const review = { ...scope, action: 'review', confirm: true, note: '已核对原题和配图', previewDigests };
const publish = { ...scope, action: 'published', confirm: true, previewDigests };
const upload = (i: number, revision: number, mode = 'manual') => ({
  ...scope,
  mode,
  revision,
  dataBase64: images[i].toString('base64'),
});

describe('私有日稿 / 图片资源上限', () => {
  it('同稿同图复用在途解码，超额请求可重试，失败释放名额', async function () {
    this.timeout(10000);
    const first = prepareImage(images[0], 'fixture');
    assert.strictEqual(prepareImage(images[0], 'fixture'), first);
    const invalid = prepareImage(Buffer.alloc(64), 'fixture');
    await Promise.all([
      assert.rejects(prepareImage(images[1], 'other'), { status: 503 }),
      assert.rejects(invalid, { status: 400 }),
      first.then(r => assert.deepStrictEqual(r, cleanImage(images[0], 'fixture'))),
    ]);
    const retry = await prepareImage(images[1], 'other');
    assert.deepStrictEqual(retry, cleanImage(images[1], 'other'));
  });
});

describe('私有日稿 / 管理员边界', function () {
  this.timeout(10000);
  for (const method of ['list', 'detail', 'image', 'sources', 'upload', 'command']) {
    it(`${method} 对无会话、伪造角色及普通用户均在触达存储前拒绝`, async () => {
      for (const [role, expected] of [
        ['', 401],
        ['user', 403],
        ['guest', 401],
        ['admin', 200],
      ] as const) {
        const controller = new XhsDraftHTTPService();
        const headers: Record<string, string> = {};
        const ctx = {
          header: { token: 'session' },
          status: 200,
          set: (k, v) => {
            headers[k] = v;
          },
        };
        controller.ctx = ctx as any;
        controller.redisService = {
          get: async () =>
            role
              ? JSON.stringify({
                  role: role === 'guest' ? 'admin' : role,
                  userId: role === 'guest' ? 'guest:a' : 'operator',
                })
              : null,
        } as any;
        let calls = 0;
        controller.drafts = {
          [method]: async (_input: any, actor: string) => {
            calls++;
            if (['upload', 'command'].includes(method)) assert.strictEqual(actor, 'operator');
            return { bytes: Buffer.from('ok'), format: 'png' };
          },
        } as any;
        await controller[method]({ role: 'admin', userId: 'forged', key: 'secret' });
        assert.strictEqual(ctx.status, expected);
        assert.strictEqual(calls, expected === 200 ? 1 : 0);
        assert.strictEqual(headers['Cache-Control'], 'private, no-store');
        assert.strictEqual(headers['X-Content-Type-Options'], 'nosniff');
      }
    });
  }
  it('未知存储错误不会泄露私有路径、凭据或内容', async () => {
    const controller = new XhsDraftHTTPService();
    controller.ctx = { set() {}, userInfo: { userId: '1', role: 'admin' } } as any;
    controller.drafts = {
      list: async () => {
        throw Error('secret/path');
      },
    } as any;
    const reply = await controller.list({});
    assert.strictEqual(controller.ctx.status, 503);
    assert.ok(!JSON.stringify(reply).includes('secret'));
  });
  it('操作人只在审计底稿保留原标识，详情、审核和历史统一脱敏', async () => {
    const { service, memory } = fixture();
    const actor = '00000001001';
    await service.command(manual, actor);
    await service.upload(upload(0, 1), actor);
    await service.upload(upload(1, 2), actor);
    const row = await service.command({ ...review, revision: 3 }, actor);
    assert.ok(!JSON.stringify(row).includes(actor));
    assert.strictEqual(row.reviewed.actor, '000****1001');
    assert.strictEqual(row.actor, row.history[0].actor);
    assert.strictEqual(memory.all[0].actor, actor);
    assert.strictEqual(memory.all[0].snapshot.reviewed.actor, actor);
  });
});

describe('私有日稿 / 图片和来源', function () {
  this.timeout(10000);
  it('限制日期、栏目、篇序、标题、来源、图片指针与重复标签', async () => {
    const { service } = fixture();
    for (const day of ['2026-02-29', '2026-1-1', '2025-13-08'])
      assert.throws(() => scopeOf({ ...scope, day }));
    for (const patch of [
      { channel: 'guest' },
      { slot: 0 },
      { title: '😀'.repeat(21) },
      { tags: ['#a', 'a'] },
      { sources: [{ ...source, question: '虚构问题' }] },
      { imageIds: ['https://invalid/image'] },
      { imageIds: ['../other'] },
      { expected: 0 },
      { expected: 1.2 },
      { expected: 19 },
    ])
      await assert.rejects(service.command({ ...manual, ...patch }, 'a'));
    await assert.rejects(service.command({ ...daily, sources: [] }, 'a'));
    await assert.rejects(service.command({ ...daily, hashes: [daily.hashes[0], daily.hashes[0]] }, 'a'));
    const row = await service.command({ ...manual, sources: [{ ...source, title: '伪造标题' }] }, 'a');
    assert.deepStrictEqual(row.sources, [source]);
  });

  it('旧稿或所选单题的编号答题步骤不等于整篇原题编号', async () => {
    const { service } = fixture();
    const body = '1、先核对剩余时间\n2、决定是否重试';
    const saved = await service.command({ ...manual, body }, 'a');
    assert.strictEqual(saved.body, body);
    await service.upload(upload(0, 1), 'a');
    await service.upload(upload(1, 2), 'a');
    const approved = await service.command({ ...review, revision: 3 }, 'a');
    assert.ok(approved.reviewed);
    const other = { ...manual, slot: 2, body };
    await assert.rejects(service.command({ ...other, completeArticle: source.articleKey }, 'a'), /编号题单/);
    await assert.rejects(service.command({ ...other, completeArticle: source.articleKey, body: '2、原题' }, 'a'), /编号题单/);
    const complete = await service.command({ ...other, completeArticle: source.articleKey, body: '1、' + source.question }, 'a');
    assert.strictEqual(complete.completeArticle, source.articleKey);
  });

  it('完整16题保持原序，完整声明拒绝缺题/乱序，流量帖单独记录人工依据', async () => {
    const { service } = fixture();
    const questions = Array.from({ length: 16 }, (_, i) => ({
      ...source,
      question: '原问题 ' + (i + 1),
    }));
    service.questionIndex = {
      load: async () => ({ index: [{ ...source, questions }] }),
    } as any;
    const draft = {
      ...manual,
      body: questions.map((q, i) => i + 1 + '、' + q.question).join('\n'),
      sources: questions,
      completeArticle: source.articleKey,
    };
    for (const invalid of [questions.slice(0, 6), questions.slice().reverse()])
      await assert.rejects(
        service.command({ ...draft, sources: invalid }, 'a')
      );
    const row = await service.command(draft, 'a');
    assert.deepStrictEqual(row.sources, questions);
    assert.strictEqual(row.completeArticle, source.articleKey);
    const traffic = { ...manual, channel: 'traffic', sources: [], expected: 1 };
    for (const evidence of [
      {
        kind: 'public-post',
        url: 'https://www.nowcoder.com.evil.test/discuss/123',
        note: '已阅读',
      },
      {
        kind: 'public-post',
        url: 'https://www.nowcoder.com/discuss/123?token=x',
        note: '已阅读',
      },
      { kind: 'observation', note: '' },
    ])
      await assert.rejects(service.command({ ...traffic, evidence }, 'a'));
    const evidence = {
      kind: 'public-post',
      url: 'https://www.nowcoder.com/discuss/123',
      note: '已人工阅读；只记录可核对的现象',
    };
    const recorded = await service.command({ ...traffic, evidence }, 'a');
    assert.deepStrictEqual(recorded.evidence, evidence);
    assert.deepStrictEqual(recorded.sources, []);
    await service.upload({ ...upload(0, 1), channel: 'traffic' }, 'a');
    const approved = await service.command({
      ...review, channel: 'traffic', revision: 2, previewDigests: [previewDigests[0]]
    }, 'a');
    assert.ok(approved.reviewed);
    assert.deepStrictEqual(approved.evidence, evidence);
    const edited = await service.command({ ...traffic, revision: 3, imageIds: approved.images.map(i => i.id) }, 'a');
    assert.ok(!edited.reviewed && !edited.evidence);
    await assert.rejects(service.command({ ...review, channel: 'traffic', revision: 4, previewDigests: [previewDigests[0]] }, 'a'));
    await assert.rejects(service.command({ ...daily, evidence }, 'a'));
    await assert.rejects(
      service.command({ ...manual, revision: 1, evidence }, 'a')
    );
  });

  it('拒绝伪图片、截断、尺寸炸弹、错误 CRC、尾随内容、非规范 Base64 和超限输入', () => {
    const enormous = Buffer.from(images[0]);
    enormous.writeUInt32BE(100000, 16);
    const damaged = Buffer.from(images[0]);
    damaged[50] ^= 1;
    for (const bytes of [
      Buffer.from('<svg onload="...">'),
      images[0].subarray(0, -4),
      damaged,
      enormous,
      Buffer.concat([images[0], Buffer.from('script')]),
      Buffer.alloc(50),
    ])
      assert.throws(() => cleanImage(bytes, 'fixture'));
    for (const bad of [
      null,
      'data:image/png;base64,A',
      'a'.repeat(6000000),
      '!!!',
      images[0].toString('base64') + '!',
    ])
      assert.throws(() => imageBytes(bad));
    const jpg = require('jpeg-js').encode(
      { width: 128, height: 128, comments: ['sensitive'], data: Buffer.alloc(128 * 128 * 4, 170) },
      90
    ).data;
    const cleaned = cleanImage(jpg, 'fixture');
    assert.strictEqual(cleaned.image.format, 'jpeg');
    assert.ok(!cleaned.bytes.includes('sensitive'));
  });

  it('私有 ACL、随机目录、读回校验、顺序、跨稿拒绝和重复上传', async () => {
    const { api, service, objects, uploads, client } = fixture();
    await api('command', manual);
    const first = await api('upload', upload(0, 1));
    assert.strictEqual((await api('upload', upload(0, 1))).revision, 2);
    assert.strictEqual(uploads.length, 1);
    assert.match(uploads[0].key, /^xhs-private\/[a-f0-9-]{36}\/[a-f0-9]{64}\.png$/);
    assert.strictEqual(uploads[0].headers['x-oss-object-acl'], 'private');
    assert.ok(uploads[0].headers['Content-MD5']);
    const id = first.images[0].id;
    assert.ok(!/xhs-private|folder|original|digest|https?:/.test(JSON.stringify(first)));
    assert.ok(!JSON.stringify(first).includes(previewDigests[0]));
    assert.deepStrictEqual(
      (await service.image({ ...scope, id, revision: 2 })).bytes,
      objects.get(uploads[0].key)
    );
    await assert.rejects(service.image({ ...scope, slot: 2, revision: 2, id }), /未关联/);
    await assert.rejects(service.image({ ...scope, id, revision: 1 }), /更新/);
    client.acl = 'public-read';
    await assert.rejects(service.image({ ...scope, id, revision: 2 }), /完整性/);
    client.acl = 'private';
    const both = await api('upload', upload(1, 2));
    const ids = both.images.map(i => i.id).reverse();
    const reorder = await api('command', { ...manual, revision: 3, imageIds: ids });
    assert.deepStrictEqual(
      reorder.images.map(i => i.id),
      ids
    );
    objects.get(uploads[0].key)![5] ^= 1;
    await assert.rejects(service.image({ ...scope, id, revision: 4 }), /完整性/);
    const approve = { ...review, revision: 4, previewDigests: previewDigests.slice().reverse() };
    await assert.rejects(api('command', approve), /完整性/);
    assert.ok((await api('detail', scope)).failure);
    objects.get(uploads[0].key)![5] ^= 1;
    assert.ok((await api('command', { ...approve, revision: 5 })).reviewed);
  });
});

describe('私有日稿 / 重入与人工记录', function () {
  // These tests run multiple real workers with TypeScript registration in sequence.
  this.timeout(15000);
  it('同日并发提交只调用一次生成回调，队列逐次复验，跨进程占用时不运行', async () => {
    const { api } = fixture();
    let count = 0;
    const directory = await fs.mkdtemp(path.join(tmpdir(), 'draft-lock-'));
    const lock = path.join(directory, '.xhs-' + scope.day + '.lock');
    const produce = async () => {
      count++;
      assert.ok((await fs.stat(lock)).isDirectory());
      return { ...content, images };
    };
    const run = () => runDaily({ ...plan, directory }, { api, produce }, scope.day);
    try {
      await fs.mkdir(lock);
      assert.deepStrictEqual(await run(), [{ day: scope.day, state: 'blocked', reason: 'busy' }]);
      assert.strictEqual(count, 0);
      await fs.rmdir(lock);
      const results = await Promise.all(Array.from({ length: 5 }, run));
      assert.deepStrictEqual(
        results.map(r => r[0].state),
        ['draft', 'kept', 'kept', 'kept', 'kept']
      );
      assert.strictEqual(count, 1);
      assert.deepStrictEqual(await fs.readdir(directory), []);
    } finally {
      await fs.rm(directory, { recursive: true });
    }
  });

  it('日计划在请求前校验所有位置，禁止重复配置、任意目的地或无会话调用', async () => {
    let calls = 0;
    const local = {
      api: async () => {
        calls++;
      },
    };
    const first = plan.slots[0];
    for (const extra of [first, { ...first, slot: 100 }, { ...first, channel: 'unknown' }])
      await assert.rejects(runDaily({ ...plan, slots: [first, extra] }, local, scope.day));
    await assert.rejects(runDaily(plan, local, '2026-02-29'));
    assert.strictEqual(calls, 0);
    assert.throws(() => makeClient('https://external.invalid', 'fake'));
    assert.throws(() => makeClient('http://127.0.0.1:8080', ''));
    assert.throws(() => makeClient('http://127.0.0.1:8080@external.invalid', 'fake'));
  });

  it('本机交接文件要与原题一致且不可通过路径、软链接或硬链接读取其他文件', async () => {
    const root = await fs.mkdtemp(path.join(tmpdir(), 'draft-pack-'));
    const dir = path.join(root, scope.day, 'interview-1');
    const manifest = (name: string, original = source) =>
      fs.writeFile(
        path.join(dir, 'draft.json'),
        JSON.stringify({ ...content, source: original, images: [name] })
      );
    try {
      await fs.mkdir(dir, { recursive: true });
      const other = path.join(root, 'outside.png');
      await fs.writeFile(other, images[0]);
      await fs.symlink(other, path.join(dir, 'symbolic.png'));
      await fs.link(other, path.join(dir, 'hard.png'));
      const read = () => fromDirectory(root)({ scope, source });
      for (const name of ['../../outside.png', 'symbolic.png', 'hard.png', 'none.jpg']) {
        await manifest(name);
        await assert.rejects(read(), /缺少本地图片/);
      }
      await fs.writeFile(path.join(dir, '01.png'), images[0]);
      await manifest('01.png', { ...source, question: '不是原题' });
      await assert.rejects(read(), /原题不符/);
      await manifest('01.png');
      assert.deepStrictEqual((await read()).images, [images[0]]);
    } finally {
      await fs.rm(root, { recursive: true });
    }
  });

  it('真实 HTTP 所需的 Midway 参数装饰器保持异步入口', () => {
    for (const method of ['list', 'detail', 'image', 'sources', 'upload', 'command'])
      assert.strictEqual(XhsDraftHTTPService.prototype[method].constructor.name, 'AsyncFunction');
  });

  it('已经预览的旧版本在核对或标记期间发生编辑，旧请求都不能写到新版', async () => {
    for (const request of [review, publish]) {
      const { api, service } = fixture();
      await api('command', daily);
      await api('upload', upload(0, 1, 'daily'));
      let row = await api('upload', upload(1, 2, 'daily'));
      if (request === publish) row = await api('command', { ...review, revision: 3 });
      const { revision } = row;
      const verify = service.assets.verify.bind(service.assets);
      service.assets.verify = async (folder, refs) => {
        await verify(folder, refs);
        await api('command', {
          ...manual,
          revision,
          imageIds: refs.map(i => i.id),
          title: '另一位管理员已修改',
        });
      };
      await assert.rejects(api('command', { ...request, revision }), err => (err as any).status === 409);
      const latest = await api('detail', scope);
      assert.strictEqual(latest.title, '另一位管理员已修改');
      assert.strictEqual(latest.status, 'draft');
      assert.ok(!latest.reviewed);
    }
  });

  it('第 2/3 张存储失败后只续传余图，失败版本、图片顺序与用户修改均保留', async () => {
    const { client, api, uploads, memory } = fixture();
    const trio = [...images, image(3)];
    const job = { ...plan, slots: [{ ...plan.slots[0], expected: 3 }] };
    const run = () =>
      runDaily(job, { api, produce: async () => ({ ...content, images: trio }) }, scope.day);
    const put = client.put.bind(client);
    let count = 0;
    client.put = async (key, bytes, options) => {
      if (++count === 2) throw Error('fixture failure');
      return put(key, bytes, options);
    };
    const [failed] = await run();
    assert.strictEqual(failed.state, 'failed');
    assert.ok(failed.recorded);
    assert.strictEqual((await api('detail', scope)).images.length, 1);
    assert.strictEqual((await run())[0].state, 'draft');
    assert.strictEqual(uploads.length, 3);
    assert.deepStrictEqual(
      memory.all[0].snapshot.images.map(i => i.original),
      trio.map(sha)
    );
    assert.strictEqual(memory.all.filter(r => r.action === 'failed').length, 1);
    const row = await api('detail', scope);
    await api('command', { ...manual, revision: row.revision, imageIds: [row.images[0].id] });
    const [blocked] = await run();
    assert.strictEqual(blocked.state, 'blocked');
    assert.strictEqual(blocked.reason, 'manual');
    assert.strictEqual(blocked.count, 1);
    await assert.rejects(api('upload', upload(1, row.revision + 1, 'daily')));
    assert.strictEqual((await api('detail', scope)).images.length, 1);
  });

  it('只修复未入库的坏图，已验收前缀、原文和人工稿都不能被新清单替换', async () => {
    const { api, uploads } = fixture();
    const run = (files: Buffer[]) =>
      runDaily(plan, { api, produce: async () => ({ ...content, images: files }) }, scope.day);
    const [broken] = await run([images[0], Buffer.alloc(180)]);
    assert.strictEqual(broken.failure, 'image');
    assert.strictEqual(broken.recorded, true);
    const partial = await api('detail', scope);
    assert.strictEqual(partial.images.length, 1);
    const retry = { ...daily, revision: partial.revision };
    await assert.rejects(api('command', { ...retry, revision: partial.revision - 1 }), /更新/);
    await assert.rejects(api('command', { ...retry, body: '不能换稿' }), /更新/);
    await assert.rejects(api('command', { ...retry, hashes: [sha(image(3)), daily.hashes[1]] }), /更新/);
    assert.strictEqual((await run(images))[0].state, 'draft');
    assert.strictEqual(uploads.length, 2);
    const repaired = await api('detail', scope);
    assert.strictEqual(repaired.images[0].id, partial.images[0].id);
    assert.strictEqual(repaired.failure, undefined);
    assert.ok(repaired.history.some(h => h.action === 'failed'));
  });

  it('日稿重跑会复验所有图片，存储丢失时撤回核对，恢复后仍需要人工核对', async () => {
    const { api, objects, uploads } = fixture();
    let produces = 0;
    const run = () =>
      runDaily(
        plan,
        {
          api,
          produce: async () => {
            produces++;
            return { ...content, images };
          },
        },
        scope.day
      );
    const [written] = await run();
    const reviewed = await api('command', { ...review, revision: written.revision });
    const key = uploads[0].key;
    const bytes = objects.get(key)!;
    objects.delete(key);
    const [bad] = await run();
    assert.strictEqual(bad.state, 'failed');
    assert.strictEqual(bad.failure, 'storage');
    assert.strictEqual(bad.recorded, true);
    const missing = await api('detail', scope);
    assert.strictEqual(missing.revision, reviewed.revision + 1);
    assert.ok(!missing.reviewed && missing.failure);
    await run();
    assert.strictEqual((await api('detail', scope)).revision, missing.revision);
    objects.set(key, bytes);
    assert.strictEqual((await run())[0].state, 'kept');
    const recovered = await api('detail', scope);
    assert.ok(!recovered.reviewed && !recovered.failure);
    assert.strictEqual(recovered.history[0].action, 'verified');
    assert.strictEqual((await run())[0].revision, recovered.revision);
    assert.strictEqual(produces, 1);
  });

  it('手工新建与日稿同时争用同一位置，只有一个版本，其他栏目、篇序不受影响', async () => {
    const { api, memory } = fixture();
    const results = await Promise.allSettled([api('command', manual), api('command', daily)]);
    assert.strictEqual(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.strictEqual(memory.all.length, 1);
    await api('command', { ...daily, channel: 'traffic' });
    await api('command', { ...daily, slot: 2 });
    assert.strictEqual(memory.all.length, 3);
  });
  it('同时写入同一日稿只产生一条记录，拒绝异稿、乱序图、重复图与伪造汇报', async () => {
    const { api, memory } = fixture();
    const created = await Promise.all(Array.from({ length: 5 }, () => api('command', daily)));
    assert.ok(created.every(r => r.revision === 1 && !r.images.length));
    assert.strictEqual(memory.all.length, 1);
    await assert.rejects(api('command', { ...daily, title: '同槽不同稿' }), /更新/);
    await assert.rejects(api('upload', upload(1, 1, 'daily')), /不一致/);
    await assert.rejects(api('command', { ...review, revision: 1 }), /补齐/);
    await assert.rejects(api('command', { ...publish, revision: 1 }), /补齐/);
    await api('upload', upload(0, 1, 'daily'));
    await assert.rejects(api('command', { ...review, revision: 2 }), /补齐/);
    const both = await api('upload', upload(1, 2, 'daily'));
    assert.strictEqual(both.status, 'draft');
    for (const seen of [undefined, previewDigests.slice().reverse(), both.images.map(i => i.id)])
      await assert.rejects(api('command', { ...review, revision: 3, previewDigests: seen }), /预览/);
    await assert.rejects(api('command', { ...publish, revision: 3 }), /先核对/);
    await assert.rejects(api('command', { ...review, revision: 3, confirm: false }), /人工确认/);
    await assert.rejects(api('command', { ...scope, action: 'failed', failure: 'write', revision: 3 }));
  });

  it('保存新版本使旧审核失效，已发布稿锁定，撤销也留历史', async () => {
    const { api, service, memory } = fixture();
    await api('command', daily);
    await api('upload', upload(0, 1, 'daily'));
    const row = await api('upload', upload(1, 2, 'daily'));
    const checked = await api('command', { ...review, revision: 3 });
    assert.strictEqual(checked.reviewed.note, review.note);
    const change = {
      ...manual,
      title: '修改过的标题',
      imageIds: row.images.map(i => i.id),
      revision: 4,
    };
    const edit = await api('command', change);
    assert.ok(!edit.reviewed);
    assert.strictEqual((await api('command', daily)).title, change.title);
    await assert.rejects(api('command', change), /更新/);
    await assert.rejects(api('command', { ...publish, revision: 5 }), /先核对/);
    await api('command', { ...review, revision: 5 });
    const recorded = await service.command(
      { ...publish, actor: 'fake', revision: 6, publishedAt: '2099' },
      'b'
    );
    assert.strictEqual(recorded.status, 'published');
    assert.strictEqual(recorded.publishedAt, recorded.at);
    assert.strictEqual(memory.all[0].actor, 'b');
    assert.notStrictEqual(recorded.actor, 'fake');
    assert.strictEqual((await api('command', daily)).revision, 7);
    await assert.rejects(api('command', { ...change, revision: 7 }), /锁定/);
    const reopened = await api('command', { ...scope, action: 'reopen', confirm: true, revision: 7 });
    assert.strictEqual(reopened.status, 'draft');
    assert.ok(!reopened.reviewed);
    assert.strictEqual(memory.all[1].snapshot.publishedAt, recorded.at);
  });

  it('默认关闭且上海跨日正确，按两栏多篇执行、重复运行不再次生成', async () => {
    assert.strictEqual(shanghaiDay(new Date('2026-12-24T16:00:00Z')), scope.day);
    assert.strictEqual((await runDaily({}, {}))[0].state, 'disabled');
    const { api, uploads } = fixture();
    let count = 0;
    const produce = async params => {
      assert.deepStrictEqual(Object.keys(params).sort(), ['brief', 'expected', 'scope', 'source']);
      count++;
      return { ...content, images };
    };
    const slots = [
      plan.slots[0],
      { ...plan.slots[0], slot: 2 },
      { ...plan.slots[0], channel: 'traffic' },
    ];
    const run = () => runDaily({ ...plan, slots }, { api, produce }, scope.day);
    assert.deepStrictEqual(
      (await run()).map(r => r.state),
      ['draft', 'draft', 'draft']
    );
    assert.deepStrictEqual(
      (await run()).map(r => r.state),
      ['kept', 'kept', 'kept']
    );
    assert.strictEqual(count, 3);
    assert.strictEqual(uploads.length, 6);
  });

  it('无图、重复图、未核实来源、不可用存储均记录失败，重试补全后保留轨迹', async () => {
    const { api, client } = fixture();
    const run = (files: Buffer[]) =>
      runDaily(plan, { api, produce: async () => ({ ...content, images: files }) }, scope.day);
    for (const files of [[], [images[0]], [images[0], images[0]]]) {
      const [result] = await run(files);
      assert.strictEqual(result.state, 'failed');
      assert.strictEqual(result.recorded, true);
      assert.strictEqual((await api('detail', scope)).images.length, 0);
      assert.strictEqual((await api('detail', scope)).expected, 2);
    }
    const [badSource] = await runDaily(
      { ...plan, slots: [{ ...plan.slots[0], question: '不在索引中' }] },
      { api },
      scope.day
    );
    assert.strictEqual(badSource.failure, 'source');
    client.fail = true;
    const [fail] = await run(images);
    assert.strictEqual(fail.state, 'failed');
    assert.strictEqual(fail.recorded, true);
    client.fail = false;
    assert.strictEqual((await run(images))[0].state, 'draft');
    const row = await api('detail', scope);
    assert.strictEqual(row.images.length, 2);
    assert.ok(!row.failure);
    assert.ok(row.history.filter(h => h.action === 'failed').length >= 5);
  });
});
