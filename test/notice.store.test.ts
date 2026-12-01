import * as assert from 'assert';
import { NoticeStore } from '../src/service/notice/store';
import { NoticeService } from '../src/service/notice';
import { TreeholeService } from '../src/service/treehole';
import { renderTitle, isMuted } from '../src/service/notice/render';

describe('消息中心文案', () => {
  it('单条用原句，合并后换成复数', () => {
    assert.strictEqual(
      renderTitle({ kind: 'idea_like', cnt: 1, actor_name: '元气调参侠', text: '' }),
      '元气调参侠 赞了你的想法'
    );
    assert.strictEqual(
      renderTitle({ kind: 'idea_like', cnt: 3, actor_name: '元气调参侠', text: '' }),
      '元气调参侠 等 3 人赞了你的想法'
    );
    assert.strictEqual(
      renderTitle({ kind: 'th_react', cnt: 2, actor_name: '', text: '有人给了你一个「抱抱」' }),
      '有 2 个人回应了你的纸条'
    );
    assert.strictEqual(
      renderTitle({ kind: 'badge', cnt: 1, actor_name: '', text: '连学 7 天' }),
      '你获得了新徽章「连学 7 天」'
    );
  });

  it('静音按分类和来源两个维度', () => {
    assert.ok(isMuted('th_comment', ['treehole']));
    assert.ok(!isMuted('idea_reply', ['treehole']));
    assert.ok(isMuted('idea_like', ['like']));
    assert.ok(isMuted('badge', ['system']));
    assert.ok(!isMuted('idea_reply', ['like', 'system']));
  });
});

/** 对着真 MySQL：合并、未读、静音、已读、匿名、树洞转进来。本地没有库时整组跳过。 */
describe('消息中心（真 MySQL）', function () {
  this.timeout(60000);
  let conn: any;
  let q: (sql: string, params?: any[]) => Promise<any>;
  const dbName = `notice_test_${Date.now()}`;
  let store: NoticeStore;
  const A = '13800000001';
  const B = '13800000002';

  before(async function () {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const mysql = require('mysql2/promise');
      conn = await mysql.createConnection({
        host: process.env.DB_HOST || '127.0.0.1',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASS ?? '',
        connectTimeout: 3000,
        dateStrings: true,
      });
      await conn.query(`CREATE DATABASE \`${dbName}\` DEFAULT CHARSET utf8mb4`);
      await conn.query(`USE \`${dbName}\``);
    } catch {
      this.skip();
    }
    q = async (sql, params) => {
      const [rows] = await conn.query(sql, params);
      return rows;
    };
    store = new NoticeStore(q);
  });

  after(async () => {
    if (conn) {
      await conn.query(`DROP DATABASE IF EXISTS \`${dbName}\``).catch(() => {});
      await conn.end().catch(() => {});
    }
  });

  it('同一条想法的赞没读之前合并成一条，读过之后再来是新的一条', async () => {
    for (const who of ['甲', '乙', '丙'])
      await store.push({
        userId: A,
        kind: 'idea_like',
        groupKey: 'idea:1',
        actorName: who,
        excerpt: '上下文不是记忆',
        link: '/knowledge?activeKey=k#a-1',
      });
    let { items } = await store.list(A, {});
    assert.strictEqual(items.length, 1);
    assert.strictEqual(items[0].title, '丙 等 3 人赞了你的想法');
    assert.strictEqual(items[0].excerpt, '上下文不是记忆');
    await store.markRead(A, { ids: [items[0].id] });
    await store.push({ userId: A, kind: 'idea_like', groupKey: 'idea:1', actorName: '丁' });
    ({ items } = await store.list(A, {}));
    assert.strictEqual(items.length, 2);
    assert.strictEqual(items[0].title, '丁 赞了你的想法');
    assert.strictEqual(items[0].read, false);
    assert.strictEqual(items[1].read, true);
  });

  it('回复不合并；未读按分类计数，静音的不计', async () => {
    await store.push({ userId: B, kind: 'idea_reply', actorName: '甲', groupKey: 'r:1' });
    await store.push({ userId: B, kind: 'idea_reply', actorName: '乙', groupKey: 'r:1' });
    await store.push({ userId: B, kind: 'idea_like', groupKey: 'idea:9', actorName: '丙' });
    await store.push({ userId: B, kind: 'badge', groupKey: 'badge:new', text: '初来乍到' });
    assert.deepStrictEqual(await store.unread(B), { reply: 2, like: 1, system: 1, total: 4 });
    await store.setMuted(B, ['like', 'bogus' as any]);
    assert.deepStrictEqual(await store.muted(B), ['like']);
    assert.deepStrictEqual(await store.unread(B), { reply: 2, like: 0, system: 1, total: 3 });
    // 静音只是不亮红点，列表里照样有
    assert.strictEqual((await store.list(B, { category: 'like' })).items.length, 1);
  });

  it('按分类 / 按跳转地址 / 全部标已读，只动自己的', async () => {
    await store.push({ userId: B, kind: 'th_comment', groupKey: 'th:comment:5', text: '有人回了你的纸条', link: '/treehole/n/5' });
    await store.markReadByLink(B, '/treehole/n/5');
    let u = await store.unread(B);
    assert.strictEqual(u.reply, 2);
    await store.markRead(B, { category: 'reply' });
    u = await store.unread(B);
    assert.strictEqual(u.reply, 0);
    assert.strictEqual(u.system, 1);
    await store.markRead(B, { category: 'all' });
    assert.strictEqual((await store.unread(B)).total, 0);
    // A 的不受影响
    assert.strictEqual((await store.unread(A)).like, 1);
  });

  it('分页：offset + hasMore', async () => {
    const C = '13800000003';
    for (let i = 0; i < 5; i++)
      await store.push({ userId: C, kind: 'idea_reply', actorName: `人${i}` });
    const p1 = await store.list(C, { limit: 3 });
    const p2 = await store.list(C, { limit: 3, offset: 3 });
    assert.strictEqual(p1.items.length, 3);
    assert.ok(p1.hasMore);
    assert.strictEqual(p2.items.length, 2);
    assert.ok(!p2.hasMore);
  });

  it('树洞消息即使误写了昵称也不往外给', async () => {
    await store.push({ userId: A, kind: 'th_react', groupKey: 'th:react:7', actorName: '不该出现', actorSlug: 'x', text: '有人给了你一个「抱抱」' });
    const { items } = await store.list(A, { category: 'like' });
    const th = items.find(i => i.kind === 'th_react')!;
    assert.strictEqual(th.actorName, '');
    assert.strictEqual(th.actorSlug, '');
    assert.strictEqual(th.sourceLabel, '校招树洞');
  });

  it('撤回按合并键前缀删', async () => {
    await store.push({ userId: A, kind: 'idea_reply', groupKey: 'idea:42:r:1', actorName: '甲' });
    await store.push({ userId: A, kind: 'idea_reply', groupKey: 'idea:420:r:1', actorName: '乙' });
    await store.retract('idea:42:');
    const { items } = await store.list(A, { limit: 50 });
    assert.ok(!items.some(i => i.actorName === '甲'));
    assert.ok(items.some(i => i.actorName === '乙'));
  });

  it('树洞的回应同时进铃铛，带纸条原文，可从「我的树洞」一起标已读', async () => {
    const notice = new NoticeService();
    notice.dataSourceManager = { getDataSource: () => ({ query: q }) } as any;
    notice.redisService = { set: async () => 'OK' } as any;
    notice.entitlementService = { currentExpiry: async () => null } as any;
    const th = new TreeholeService();
    th.dataSourceManager = notice.dataSourceManager;
    th.noticeService = notice;
    th.llm = async (_s, _u, _id, json) =>
      json ? JSON.stringify({ risk: 'none', bereavement: false, reason: '' }) : '听见了';
    th.alert = async () => undefined;
    const D = '13800000004';
    const E = '13800000005';
    const r: any = await th.createNote(D, {
      mood: 'fail',
      content: '投了四十家只有三个笔试，今天又挂了一个',
      replyMode: 'hug',
      wantIris: false,
    });
    const noteId = Number(r.note?.id ?? r.id);
    assert.ok(noteId > 0, '写纸条应返回 id');
    await th.comment(E, 'user', { noteId, content: '我也是，十月底才开始有面试' });
    const u = await notice.unread(D);
    assert.strictEqual(u.reply, 1);
    const { items } = await notice.list(D, {});
    assert.strictEqual(items[0].kind, 'th_comment');
    assert.strictEqual(items[0].link, `/treehole/n/${noteId}`);
    assert.ok(items[0].excerpt.startsWith('投了四十家'));
    assert.strictEqual(items[0].actorName, '');
    await th.readNotices(D);
    assert.strictEqual((await notice.unread(D)).total, 0);
  });

  it('会员快到期：到期前 7 天提醒一次，不重复', async () => {
    const notice = new NoticeService();
    notice.dataSourceManager = { getDataSource: () => ({ query: q }) } as any;
    notice.redisService = { set: async () => 'OK' } as any;
    const exp = new Date(Date.now() + 5 * 86400000 - 3600000);
    notice.entitlementService = { currentExpiry: async () => exp } as any;
    const F = '13800000006';
    await notice.unread(F);
    await notice.unread(F);
    const { items } = await notice.list(F, {});
    assert.strictEqual(items.length, 1);
    assert.strictEqual(items[0].title, '你的会员还有 5 天到期');
    assert.strictEqual(items[0].category, 'system');
  });
});
