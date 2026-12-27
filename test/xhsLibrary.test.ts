import * as assert from 'assert';
import { copyOf, scopeOf, sha } from '../src/service/xhsDrafts/model';
import { editionOf } from '../src/service/xhsDrafts/edition';
import { fixture, image, scope } from './xhsDrafts.fixture';
import { XhsDraftHTTPService } from '../src/function/xhsDrafts';
import {
  issueWriter,
  writerActor,
  writerView,
} from '../src/service/xhsDrafts/writer';

const file = image(4);
const digest = sha(file);
const editionSource = {
  url: 'https://www.nowcoder.com/discuss/12345',
  sourceHash: sha('private archive'),
  published: '2026-10-02T01:00:00Z',
  checkedAt: '2026-10-07T01:00:00Z',
};
const interview = {
  company: '示例',
  role: '后端',
  round: '一面',
  anchors: [
    ['原文一', '自我介绍。'],
    ['原文二', '介绍项目。'],
  ].map(pair => pair.map(sha)),
};
const discussion = {
  observedAt: '2026-10-04T01:00:00Z',
  count: 15,
  hash: sha('discussion'),
};
const oldIntro = '看完示例后端一面，我觉得项目取舍比背术语更值得准备。';
const defaultIntro = '示例后端一面。项目取舍问得挺细，准备时别只背术语。';
const plan = {
  ...scope,
  revision: 0,
  action: 'daily',
  title: '示例后端一面',
  body: defaultIntro + '\n\n1、自我介绍。\n2、介绍项目。',
  tags: ['面经'],
  sources: [],
  expected: 1,
  hashes: [digest],
  edition: {
    source: { ...editionSource, interview: { ...interview, presentation: { style: 'direct-v2', introHash: sha(defaultIntro) } } },
    tool: 'image_gen',
    prompts: [sha('prompt')],
  },
};
const upload = {
  ...scope,
  mode: 'daily',
  revision: 1,
  dataBase64: file.toString('base64'),
};
const trend = {
  ...plan,
  channel: 'traffic',
  title: '本机测试',
  body: '独立的观察稿。',
  edition: { ...plan.edition, source: { ...editionSource, discussion } },
};

describe('定时成品 / 整篇与独立观察', function () {
  this.timeout(15000);
  it('新版直接场次与讨论不破坏完整题序，旧稿仍兼容', async () => {
    const intro = '示例后端一面。项目追问比单背概念更考验取舍。\n\n这场一面的问题：';
    const discussion = '你们面后端，也会被追问项目取舍吗？';
    const lines = '1、自我介绍。\n2、介绍项目。';
    const create = (opening = intro, closing = discussion, questionLines = lines) => ({
      ...plan,
      title: '面后端也问项目取舍？',
      body: opening + '\n\n' + questionLines + (closing ? '\n\n' + closing : ''),
      edition: { ...plan.edition, source: { ...editionSource, interview: {
        ...interview, presentation: { style: 'direct-v2', introHash: sha(opening), ...(closing && { discussionHash: sha(closing) }) },
      } } },
    });
    for (const invalid of [
      create('', ''),
      create('   ', ''),
      create('整理自候选人自述。示例后端一面，我看了。'),
      create('看完这场示例后端一面，我有点感慨。'),
      { ...create(), title: '看完这场示例后端一面，我有点感慨' },
      create('示例后端一面。看完这场示例后端一面，我有点感慨。'),
      create('示例后端一面，原序问题如下。\n\n看完这场示例后端一面，我有点感慨。'),
      create('刚面完示例后端一面，被问懵了，项目取舍问得特别细。'),
      create('昨天去面试了示例后端一面，项目取舍问得特别细。'),
      create('示例后端一面，刚面完，被问懵了，项目取舍问得特别细。'),
      create('看完这场示例后端一面，有点感慨，项目取舍问得挺细。'),
      create('示例后端一面，读完这场面试，我有点感慨，项目取舍问得挺细。'),
      create('看完示例后端一面，我觉得项目取舍更重要。'),
      create('示例后端一面，我昨天面了这个岗位。'),
      create('我刚面完示例后端一面，被问懵了。'),
      create('看完示例后端一面，我很意外。面试官追问我怎样做项目。'),
      create('这场示例后端一面 Agent 问得还挺细的。我把题目按顺序放在下面了。'),
      create('示例后端一面，我觉得所有后端岗都考AI。'),
      create('示例后端一面，我觉得保过。'),
      create('看完一面，我有点意外。'),
      create('我觉得项目取舍值得准备。\n\n这是示例后端一面。'),
      create(intro + '\n\n3、额外题'),
      create(intro, '3、额外题？'),
      create(intro, '一、额外题？'),
      create(intro + '\n\n１、额外题'),
      create(intro, '你被问到项目吗？你怎么准备的？'),
      create(intro, discussion, '2、介绍项目。\n1、自我介绍。'),
      create(intro, discussion, lines + '\n3、额外题'),
      create(intro, discussion, '1、自我介绍。\n2、介绍项目。答案：略'),
    ]) {
      const { api } = fixture();
      await assert.rejects(api('command', invalid), { status: 400 });
    }
    const { api } = fixture();
    const accepted = await api('command', create());
    assert.equal(accepted.body, create().body);
    assert.equal(accepted.edition, true);
    assert.ok(!JSON.stringify(accepted).includes(sha(intro)));
    assert.ok(!JSON.stringify(accepted).includes(editionSource.url));
    assert.equal((await api('command', create())).revision, accepted.revision);
    const { api: shortPost } = fixture();
    const shortIntro = '示例后端一面。项目问得细。';
    assert.ok(shortIntro.length < 20);
    assert.equal((await shortPost('command', create(shortIntro, ''))).body, shortIntro + '\n\n' + lines);
    const { api: withoutDiscussion } = fixture();
    assert.equal((await withoutDiscussion('command', create(intro, ''))).body, intro + '\n\n' + lines);
    // v1 retains exact historic style and hashes, but cannot enter an empty slot.
    const oldPlan = { ...plan,
      body: oldIntro + '\n\n' + lines,
      edition: { ...plan.edition, source: { ...editionSource, interview: {
        ...interview, presentation: { style: 'editorial-v1', introHash: sha(oldIntro) },
      } } },
    };
    const { api: freshV1 } = fixture();
    await assert.rejects(freshV1('command', oldPlan), { status: 400 });
    const { api: historicalV1, memory: v1Memory } = fixture();
    const oldScope = scopeOf(oldPlan);
    const oldCopy = copyOf(oldPlan, []);
    oldCopy.edition = editionOf(oldPlan.edition, oldCopy, oldScope);
    await v1Memory.append({
      ...oldScope, revision: 1, actor: 'fixture-v1', at: '2026-12-26T01:00:00Z', action: 'daily',
      snapshot: { ...oldCopy, folder: 'legacy-v1-fixture', manual: false, images: [],
        plan: { hashes: oldPlan.hashes, fingerprint: sha(JSON.stringify({ copy: oldCopy, hashes: oldPlan.hashes })) } },
    });
    assert.equal((await historicalV1('command', oldPlan)).body, oldPlan.body);
    const v1Upload = await historicalV1('upload', upload);
    const v1Bytes = (await historicalV1('image', { ...scope, id: v1Upload.images[0].id, revision: 2 })).bytes;
    assert.ok((await historicalV1('command', { ...scope, revision: 2, action: 'verify', previewDigests: [sha(v1Bytes)] })).ready);
    const legacyPlan = { ...plan, title: '示例后端一面',
      body: '整理自候选人自述。\n\n1、自我介绍。\n2、介绍项目。',
      edition: { ...plan.edition, source: { ...editionSource, interview } },
    };
    const { api: fresh } = fixture();
    await assert.rejects(fresh('command', legacyPlan), { status: 400 });
    const { api: legacy, memory } = fixture();
    const scopeKey = scopeOf(legacyPlan);
    const legacyCopy = copyOf(legacyPlan, []);
    legacyCopy.edition = editionOf(legacyPlan.edition, legacyCopy, scopeKey);
    await memory.append({
      ...scopeKey, revision: 1, actor: 'fixture-old', at: '2026-12-25T01:00:00Z', action: 'daily',
      snapshot: { ...legacyCopy, folder: 'legacy-fixture', manual: false, images: [],
        plan: { hashes: legacyPlan.hashes, fingerprint: sha(JSON.stringify({ copy: legacyCopy, hashes: legacyPlan.hashes })) } },
    });
    const replay = await legacy('command', legacyPlan);
    assert.equal(replay.body, legacyPlan.body);
    assert.equal(replay.revision, 1);
    const uploaded = await legacy('upload', upload);
    const bytes = (await legacy('image', { ...scope, id: uploaded.images[0].id, revision: 2 })).bytes;
    assert.ok((await legacy('command', { ...scope, revision: 2, action: 'verify', previewDigests: [sha(bytes)] })).ready);
    const { api: privateFields } = fixture();
    const personalQuestion = create(intro, '', '1、自我介绍。\n2、个人联系：13812345678');
    personalQuestion.edition.source.interview.anchors = [
      interview.anchors[0], [interview.anchors[1][0], sha('个人联系：13812345678')]
    ];
    await assert.rejects(privateFields('command', personalQuestion), { status: 400 });
    await assert.rejects(privateFields('command', { ...create(), tags: ['private@example.com'] }), { status: 400 });
  });

  it('读回失败只允许用本稿同一文件修复，需重新验证，不能抢占人工核对', async () => {
    const { api, objects, uploads } = fixture();
    await api('command', plan);
    const row = await api('upload', upload);
    const id = row.images[0].id;
    const previewDigests = [
      sha((await api('image', { ...scope, id, revision: 2 })).bytes),
    ];
    const verify = { ...scope, revision: 2, action: 'verify', previewDigests };
    await api('command', verify);
    objects.clear();
    await assert.rejects(api('command', { ...verify, revision: 3 }), {
      status: 503,
    });
    const broken = await api('detail', scope);
    assert.strictEqual(broken.failureCode, 'storage');
    assert.strictEqual(broken.ready, false);
    const repair = { ...upload, revision: 4, repair: true };
    await assert.rejects(
      api('upload', { ...repair, dataBase64: image(5).toString('base64') }),
      { status: 409 }
    );
    await assert.rejects(api('upload', { ...repair, repair: false }), {
      status: 409,
    });
    const recovered = await api('upload', repair);
    assert.strictEqual(recovered.images.length, 1);
    assert.strictEqual(recovered.images[0].id, id);
    assert.ok(!recovered.ready && !recovered.reviewed);
    assert.strictEqual(
      (await api('upload', { ...repair, revision: 5 })).revision,
      5
    );
    assert.strictEqual(uploads.length, 2);
    assert.strictEqual(uploads[0].key, uploads[1].key);
    assert.ok((await api('command', { ...verify, revision: 5 })).ready);
    await api('command', {
      ...verify,
      revision: 6,
      confirm: true,
      action: 'review',
    });
    await assert.rejects(api('upload', { ...repair, revision: 7 }), {
      status: 409,
    });
    assert.ok((await api('detail', scope)).reviewed);
  });

  it('旧失败版本在重试前已被人工保存，过时任务和错误回执不能写入', async () => {
    const { api } = fixture();
    const failed = await api('command', {
      ...scope,
      action: 'failed',
      revision: 0,
      expected: 1,
      failure: 'image',
    });
    assert.ok(!failed.ready && !failed.hasCopy && failed.revision === 1);
    await assert.rejects(api('command', plan), { status: 409 });
    const { content } = require('./xhsDrafts.fixture');
    const manual = await api('command', {
      ...content,
      ...scope,
      revision: 1,
      action: 'save',
      imageIds: [],
    });
    assert.strictEqual(manual.origin, 'manual');
    await assert.rejects(api('command', { ...plan, revision: 2 }), {
      status: 409,
    });
    await assert.rejects(
      api('command', {
        ...scope,
        revision: 2,
        action: 'failed',
        failure: 'image',
      }),
      { status: 409 }
    );
    assert.deepStrictEqual(writerView(manual), {
      protected: true,
      revision: 2,
    });
    assert.strictEqual((await api('detail', scope)).title, manual.title);
  });

  it('短时写授权按北京时间限制日期、篇序和动作，既不能登录也不能代替人确认', async () => {
    const records = new Map<string, string>();
    const redis: any = {
      set: async (k, v, flag, ttl) => {
        assert.strictEqual(flag, 'EX');
        assert.strictEqual(ttl, 1800);
        records.set(k, v);
      },
      get: async k => records.get(k),
    };
    const { token, day } = await issueWriter(redis, 'admin-1');
    assert.ok(
      ![...records.keys()].some(
        k => k.includes(token) || k.startsWith('token:')
      )
    );
    const data = { ...scope, day };
    for (const route of ['list', 'sources', 'lease'])
      await assert.rejects(writerActor(redis, token, route, data), {
        status: 403,
      });
    for (const action of ['save', 'review', 'published', 'reopen', 'daily'])
      await assert.rejects(
        writerActor(redis, token, 'command', { ...data, action }),
        { status: 403 }
      );
    for (const fields of [{ day: '2000-01-02' }, { slot: 2 }])
      await assert.rejects(
        writerActor(redis, token, 'detail', { ...data, ...fields }),
        { status: 403 }
      );
    await assert.rejects(
      writerActor(redis, token, 'upload', { ...data, mode: 'manual' }),
      { status: 403 }
    );
    assert.strictEqual(
      await writerActor(redis, token, 'command', { ...plan, day }),
      'admin-1'
    );
    const controller = new XhsDraftHTTPService();
    const ctx = { header: { token }, status: 200, set: () => {} };
    controller.ctx = ctx as any;
    controller.redisService = redis;
    controller.drafts = {
      detail: async () => ({ origin: 'manual', revision: 9, body: 'private' }),
    } as any;
    // Bootstrapped Midway extracts @Query(ALL) from the event. The isolated
    // controller uses the argument directly. Supply the same scope to both.
    const request = { ...data, query: data };
    assert.deepStrictEqual(await controller.detail(request), {
      success: true,
      data: { protected: true, revision: 9 },
    });
    await controller.image(request);
    assert.strictEqual(ctx.status, 409);
    await controller.lease();
    assert.strictEqual(ctx.status, 403);
    assert.strictEqual(records.size, 1);
    records.forEach((v, k) =>
      records.set(
        k,
        JSON.stringify({ ...JSON.parse(v), expires: Date.now() - 1 })
      )
    );
    await assert.rejects(writerActor(redis, token, 'detail', data), {
      status: 401,
    });
    await assert.rejects(writerActor(redis, token + '0', 'detail', data), {
      status: 401,
    });
  });
  it('题单次序、完整性、岗位、原始摘要、来源范围、栏目和槽强绑定', async () => {
    const { api } = fixture();
    for (const fields of [
      { body: plan.body.replace('介绍项目。', '自我介绍。') },
      { body: plan.body + '\n额外引流' },
      { body: plan.body.slice(0, -7) },
      { slot: 2 },
      { channel: 'traffic' },
      { title: '全网最高频面经' },
      { edition: { ...plan.edition, prompts: [] } },
      { edition: { ...plan.edition, tool: 'canvas' } },
      ...[
        { sourceHash: '' },
        { url: 'https://www.nowcoder.com.bad.test/discuss/1' },
        {
          interview: {
            ...plan.edition.source.interview,
            anchors: interview.anchors.slice().reverse(),
          },
        },
      ].map(fields => ({
        edition: {
          ...plan.edition,
          source: { ...plan.edition.source, ...fields },
        },
      })),
    ])
      await assert.rejects(api('command', { ...plan, ...fields }));
    const row = await api('command', plan);
    assert.ok(row.edition && !row.ready);
    assert.ok(!JSON.stringify(row).includes(editionSource.url));
    assert.strictEqual((await api('command', plan)).revision, 1);
    await assert.rejects(api('upload', { ...upload, mode: 'manual' }));
    assert.strictEqual((await api('detail', scope)).revision, 1);
  });
  it('独立流量不借用面经，禁止假热度或错序时间，来源不下发', async () => {
    const { api } = fixture();
    for (const changes of [
      { count: 0 },
      { observedAt: '2025-01-01T00:00:00Z' },
      { hash: 'abc' },
    ])
      await assert.rejects(
        api('command', {
          ...trend,
          edition: {
            ...trend.edition,
            source: {
              ...trend.edition.source,
              discussion: { ...discussion, ...changes },
            },
          },
        })
      );
    const row = await api('command', trend);
    assert.ok(row.edition && !row.ready);
    assert.ok(!JSON.stringify(row).includes(discussion.hash));
    assert.strictEqual(row.sources.length, 0);
    assert.strictEqual((await api('list', {})).items[0].sourceCount, 1);
  });
  it('读回逐图摘要后才 ready，审核和人工记录分开，重入不覆盖，失效图片阻断', async () => {
    const { api, client } = fixture();
    await api('command', plan);
    const stored = await api('upload', upload);
    assert.strictEqual(stored.ready, false);
    const verify = { ...scope, revision: 2, action: 'verify' };
    const picture = await api('image', {
      ...scope,
      revision: 2,
      id: stored.images[0].id,
    });
    const previewDigests = [sha(picture.bytes)];
    await assert.rejects(api('command', verify));
    await assert.rejects(
      api('command', { ...verify, previewDigests: [sha('other')] })
    );
    await assert.rejects(
      api('command', {
        ...verify,
        action: 'review',
        confirm: true,
        previewDigests,
      })
    );
    const done = await api('command', { ...verify, previewDigests });
    assert.ok(done.ready && !done.reviewed);
    assert.strictEqual(done.revision, 3);
    assert.strictEqual(
      (await api('command', { ...verify, revision: 3 })).revision,
      3
    );
    client.acl = 'public-read';
    await assert.rejects(api('command', { ...verify, revision: 3 }));
    const broken = await api('detail', scope);
    assert.ok(!broken.ready && broken.failure);
    client.acl = 'private';
    const restored = await api('command', {
      ...verify,
      revision: 4,
      previewDigests,
    });
    assert.ok(restored.ready && !restored.reviewed);
    const review = await api('command', {
      ...scope,
      action: 'review',
      confirm: true,
      revision: 5,
      previewDigests,
    });
    assert.ok(review.reviewed && review.status === 'draft');
    const published = await api('command', {
      ...scope,
      action: 'published',
      confirm: true,
      revision: 6,
      previewDigests,
    });
    assert.strictEqual(published.status, 'published');
    assert.strictEqual((await api('command', plan)).revision, 7);
    const reopened = await api('command', {
      ...scope,
      action: 'reopen',
      confirm: true,
      revision: 7,
    });
    assert.ok(
      reopened.ready && !reopened.reviewed && reopened.origin === 'manual'
    );
  });
});
