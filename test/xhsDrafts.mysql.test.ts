import * as assert from 'assert';
import { DataSource } from 'typeorm';
import { XhsDraftStore } from '../src/service/xhsDrafts/store';
import { sha } from '../src/service/xhsDrafts/model';
import { cleanImage } from '../src/service/xhsDrafts/assets';
import { content, fixture, image, scope } from './xhsDrafts.fixture';

// Opt in only on a throwaway, socket-only local fixture with the review schema preloaded.
// No environment defaults, startup DDL or table cleanup.
const socketPath = process.env.XHS_TEST_SOCKET;
const database = process.env.XHS_TEST_DATABASE || 'xhs_fixture';
(socketPath ? describe : describe.skip)('MySQL / 日稿版本表', function () {
  this.timeout(15000);
  const store = new XhsDraftStore();
  before(async () => {
    assert.match(socketPath!, /^\/(?:private\/)?tmp\/aj-xhs\.[a-zA-Z0-9]+\/mysql\.sock$/);
    assert.match(database, /^xhs_fixture(?:_\d{1,20})?$/);
    store.db = await new DataSource({
      type: 'mysql',
      username: 'root',
      socketPath,
      database,
      charset: 'utf8mb4',
      synchronize: false,
      migrationsRun: false,
      dropSchema: false,
      logging: false,
    }).initialize();
    const [r] = await store.db.query('SELECT DATABASE() db, @@skip_networking offline, @@datadir dir');
    assert.strictEqual(r.db, database);
    assert.strictEqual(Number(r.offline), 1);
    assert.strictEqual(
      r.dir.replace(/^\/private/, ''),
      socketPath!.replace(/^\/private/, '').replace('mysql.sock', 'data/')
    );
  });
  after(async () => {
    if (store.db?.isInitialized) await store.db.destroy();
  });

  it('prepared INSERT 和 JSON 回读，八次并发写入同一日稿只有一个版本', async () => {
    const { api } = fixture(store);
    const pack = {
      ...content,
      title: '本地验证 🎛️',
      action: 'daily',
      hashes: [sha(image(1)), sha(image(2))],
    };
    const results = await Promise.all(Array.from({ length: 8 }, () => api('command', pack)));
    assert.ok(results.every(d => d.revision === 1 && d.title === pack.title));
    assert.strictEqual((await api('detail', scope)).history.length, 1);
    const calls = [1, 2].map(slot =>
      api('command', {
        ...content,
        action: 'save',
        revision: 1,
        imageIds: [],
        title: '并发编辑 ' + slot,
      })
    );
    const writers = await Promise.allSettled(calls);
    assert.strictEqual(writers.filter(w => w.status === 'fulfilled').length, 1);
    assert.strictEqual(
      writers.filter(w => w.status === 'rejected' && w.reason.status === 409).length,
      1
    );
    assert.strictEqual((await api('detail', scope)).history.length, 2);
  });

  it('失败、恢复、审核与人工标记留有记录，列表只取最新状态，不暴露私有指针', async () => {
    const { api, client } = fixture(store);
    const input = { ...scope, mode: 'manual', revision: 2, dataBase64: image(1).toString('base64') };
    client.fail = true;
    await assert.rejects(api('upload', input), /存储/);
    client.fail = false;
    await api('upload', { ...input, revision: 3 });
    await api('upload', { ...input, revision: 4, dataBase64: image(2).toString('base64') });
    const previewDigests = [1, 2].map(n => sha(cleanImage(image(n), 'fixture').bytes));
    await api('command', {
      ...scope,
      action: 'review',
      note: '已看完',
      confirm: true,
      revision: 5,
      previewDigests,
    });
    const marked = await api('command', {
      ...scope,
      action: 'published',
      revision: 6,
      confirm: true,
      previewDigests,
    });
    assert.deepStrictEqual(
      marked.history.map(h => h.action),
      ['published', 'review', 'upload', 'upload', 'failed', 'save', 'daily']
    );
    assert.strictEqual(marked.history[1].note, '已看完');
    assert.match(marked.history[4].failure, /私有/);
    const saved = await api('list', { status: 'published', day: scope.day, channel: scope.channel });
    assert.strictEqual(saved.items.length, 1);
    assert.ok(!/folder|original|xhs-private|images/.test(JSON.stringify(saved)));
    assert.strictEqual((await api('list', { status: 'draft' })).items.length, 0);
    await api('command', { ...scope, action: 'reopen', revision: 7, confirm: true });
    assert.strictEqual((await api('list', { status: 'published' })).items.length, 0);
  });

  it('多栏目分页稳定，筛选生效', async () => {
    const { api } = fixture(store);
    for (let slot = 1; slot <= 21; slot++) {
      await api('command', {
        ...content,
        channel: 'traffic',
        slot,
        action: 'save',
        revision: 0,
        imageIds: [],
      });
    }
    const first = await api('list', { channel: 'traffic', page: 1 });
    const last = await api('list', { channel: 'traffic', page: 2 });
    assert.deepStrictEqual(
      [first.items.length, first.hasMore, last.items.length, last.hasMore],
      [20, true, 1, false]
    );
    assert.strictEqual(last.items[0].slot, 21);
    assert.strictEqual((await api('list', { day: '2026-12-20' })).items.length, 0);
  });
});
