import * as assert from 'assert';
import { sha } from '../src/service/xhsDrafts/model';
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
const plan = {
  ...scope,
  revision: 0,
  action: 'daily',
  title: '示例后端一面',
  body: '整理自候选人自述。\n\n1、自我介绍。\n2、介绍项目。',
  tags: ['面经'],
  sources: [],
  expected: 1,
  hashes: [digest],
  edition: {
    source: { ...editionSource, interview },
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
      { title: '另一场一面' },
      { edition: { ...plan.edition, prompts: [] } },
      { edition: { ...plan.edition, tool: 'canvas' } },
      ...[
        { sourceHash: '' },
        { url: 'https://www.nowcoder.com.bad.test/discuss/1' },
        {
          interview: {
            ...interview,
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
