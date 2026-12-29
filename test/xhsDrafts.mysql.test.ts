import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { DataSource } from 'typeorm';
import { XhsDraftStore } from '../src/service/xhsDrafts/store';
import { sha } from '../src/service/xhsDrafts/model';
import { cleanImage } from '../src/service/xhsDrafts/assets';
import { content, fixture, image, scope } from './xhsDrafts.fixture';

// Opt in only on a throwaway socket-only local fixture, or the existing
// GitHub-hosted test workflow's disposable loopback MySQL 8 service.
// Never use an application DSN, default business database or external credentials.
const socketPath = process.env.XHS_TEST_SOCKET;
const ciFixture = !socketPath &&
  process.env.GITHUB_ACTIONS === 'true' &&
  process.env.RUNNER_ENVIRONMENT === 'github-hosted' &&
  process.env.GITHUB_REPOSITORY === 'AmbitionC/fe-journey-faas' &&
  process.env.GITHUB_WORKFLOW === 'test' &&
  process.env.NODE_ENV === 'unittest' &&
  process.env.DB_HOST === '127.0.0.1' &&
  process.env.DB_USER === 'root' &&
  process.env.DB_PASS === 'testpass';
const database = socketPath
  ? (process.env.XHS_TEST_DATABASE || 'xhs_fixture')
  : ciFixture ? 'xhs_fixture_' + process.pid : 'xhs_fixture';
if (process.env.GITHUB_ACTIONS === 'true' && !socketPath && !ciFixture)
  console.warn('[xhs mysql fixture] skipped: not the exact opted-in GitHub-hosted loopback test service');
(socketPath || ciFixture ? describe : describe.skip)('MySQL / 日稿版本表', function () {
  this.timeout(15000);
  const store = new XhsDraftStore();
  before(async () => {
    assert.match(database, /^xhs_fixture(?:_\d{1,20})?$/);
    // Socket fixture keeps the original offline/data-directory assertions.
    if (socketPath) {
      assert.match(socketPath, /^\/(?:private\/)?tmp\/aj-xhs\.[a-zA-Z0-9]+\/mysql\.sock$/);
      store.db = await new DataSource({
        type: 'mysql', username: 'root', socketPath, database,
        charset: 'utf8mb4', synchronize: false, migrationsRun: false,
        dropSchema: false, logging: false,
      }).initialize();
      const [r] = await store.db.query('SELECT DATABASE() db, @@skip_networking offline, @@datadir dir');
      assert.strictEqual(r.db, database);
      assert.strictEqual(Number(r.offline), 1);
      assert.strictEqual(r.dir.replace(/^\/private/, ''), socketPath.replace(/^\/private/, '').replace('mysql.sock', 'data/'));
      return;
    }
    // Hardcoded test service address and dummy credentials only; no selected
    // schema when creating the fresh test database, never use fe-journey.
    assert.strictEqual(ciFixture, true);
    assert.match(database, /^xhs_fixture_\d{1,20}$/);
    const config = { host:'127.0.0.1', port:3306, user:'root', password:'testpass' };
    const bootstrap = await require('mysql2/promise').createConnection(config);
    try {
      const [rows] = await bootstrap.execute('SELECT DATABASE() db, @@port port');
      assert.strictEqual(rows[0].db, null);
      assert.strictEqual(Number(rows[0].port), 3306);
      await bootstrap.query('CREATE DATABASE `' + database + '` CHARACTER SET utf8mb4');
    } finally {
      await bootstrap.end();
    }
    store.db = await new DataSource({
      type:'mysql', host:'127.0.0.1', port:3306, username:'root',
      password:'testpass', database, charset:'utf8mb4', synchronize:false,
      migrationsRun:false, dropSchema:false, logging:false,
    }).initialize();
    const [r] = await store.db.query('SELECT DATABASE() db, @@port port');
    assert.strictEqual(r.db, database);
    assert.strictEqual(Number(r.port), 3306);
    await store.db.query(fs.readFileSync(path.resolve(__dirname, '../scripts/migrations/20261225-xhs-draft-revisions.sql'), 'utf8'));
    console.log('[xhs mysql fixture] created isolated GitHub-hosted loopback test schema');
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
  it('真实JSON快照回读：喜好、改评、撤销在新服务实例仍可审计，不改正文和发布状态', async () => {
    const rowScope = { day: '2026-12-26', channel: 'traffic', slot: 1 };
    const { api } = fixture(store);
    const initial = await api('command', {
      ...content, ...rowScope, action:'save', revision:0, imageIds: [],
    });
    const good = await api('command', {
      ...rowScope, action:'feedback', revision:initial.revision, taste:'good',
    });
    const bad = await api('command', {
      ...rowScope, action:'feedback', revision:good.revision, taste:'bad', reason:'不够具体',
    });
    const topics = await api('command', {
      ...rowScope, action:'setTopics', revision:bad.revision,
      topics:[{title:'本地候选',conflict:'模拟冲突',url:'https://www.nowcoder.com/discuss/12345',observedAt:'2026-12-25',heat:'无实测'}],
    });
    const id = topics.topicCandidates[0].id;
    const rated = await api('command', { ...rowScope, action:'topicFeedback', revision:topics.revision, topicId:id,taste:'bad',reason:'话题不匹配' });
    const reloaded = await fixture(store).api('detail', rowScope);
    assert.strictEqual(reloaded.title, initial.title);
    assert.strictEqual(reloaded.status, initial.status);
    assert.strictEqual(reloaded.tasteFeedback.taste,'bad');
    assert.strictEqual(reloaded.tasteFeedback.reason,'不够具体');
    assert.strictEqual(reloaded.history.find(h=>h.action==='feedback').tasteReason,'不够具体');
    assert.strictEqual(reloaded.topicCandidates[0].tasteFeedback.taste,'bad');
    assert.strictEqual(reloaded.topicCandidates[0].tasteFeedback.reason,'话题不匹配');
    assert.strictEqual(reloaded.history[0].topicId,id);
    assert.strictEqual(reloaded.history[0].tasteFingerprint,id);
    assert.strictEqual(reloaded.history[0].taste,'bad');
    assert.strictEqual(reloaded.history[0].tasteReason,'话题不匹配');
    const cleared = await api('command',{ ...rowScope, action:'topicFeedback', revision:rated.revision, topicId:id,taste:null });
    assert.strictEqual(cleared.topicCandidates[0].tasteFeedback,null);
    assert.strictEqual(cleared.history[0].tasteTarget,'topic');
    assert.strictEqual(cleared.history[0].taste,null);
    assert.strictEqual(cleared.history[0].topicId,id);
    assert.deepStrictEqual(cleared.history.filter(h=>h.action==='feedback').map(h=>h.taste),['bad','good']);
  });
});
