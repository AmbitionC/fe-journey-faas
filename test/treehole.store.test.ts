import * as assert from 'assert';
import { TreeholeService } from '../src/service/treehole';
import { IRIS_FIXED, LIMITS } from '../src/service/treehole/rules';
import { SEED_BATCH, SEED_NOTES } from '../src/service/treehole/seedData';

/**
 * 树洞的读写流程对着真 MySQL 测（可见性、计数、通知、审核流转都在 SQL 里）。
 * CI（test.yml）有 MySQL 服务；本地没有库时整组跳过。每次跑建独立临时库，跑完删掉。
 */
describe('树洞（真 MySQL）', function () {
  this.timeout(60000);
  let conn: any;
  let q: (sql: string, params?: any[]) => Promise<any>;
  const dbName = `treehole_test_${Date.now()}`;
  let svc: TreeholeService;
  /** 模型替身：按内容里的暗号返回审核结论，其余返回 none；非 JSON 请求返回一封回信 */
  let llmDown = false;
  const alerts: string[] = [];
  const PAST = SEED_NOTES.filter(s => s.offsetMin <= 0).length;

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
    svc = new TreeholeService();
    svc.dataSourceManager = { getDataSource: () => ({ query: q }) } as any;
    svc.llm = async (_system, user, _uid, json) => {
      if (llmDown) return null;
      if (!json) return '听见了。等了这么久还没有回音，换谁都会着急，这不是你的问题。今晚先不用想明天的事，没说完的可以接着写在这里。';
      const risk = /【二级】/.test(user) ? 'crisis2' : /【三级】/.test(user) ? 'crisis3' : /【广告】/.test(user) ? 'ad' : /【刻薄】/.test(user) ? 'harsh' : 'none';
      return JSON.stringify({ risk, bereavement: false, reason: '测试' });
    };
    svc.alert = async subject => {
      alerts.push(subject);
    };
  });

  after(async () => {
    if (conn) {
      await conn.query(`DROP DATABASE IF EXISTS \`${dbName}\``).catch(() => {});
      await conn.end().catch(() => {});
    }
  });

  it('初始内容：只有到点的在墙上，视图里不带身份和标记，重复写入不重复', async () => {
    const feed = await svc.feed({ tab: 'all', userId: 'u1' });
    assert.strictEqual(feed.total, PAST);
    assert.strictEqual(feed.items.length, 12);
    assert.ok(feed.hasMore);
    for (const it of feed.items as any[]) {
      assert.strictEqual(it.user_id, undefined);
      assert.strictEqual(it.userId, undefined);
      assert.strictEqual(it.is_seed, undefined);
      assert.strictEqual(it.isSeed, undefined);
      assert.strictEqual(it.mine, false);
      assert.ok(it.alias && it.time > 0);
      // 初始纸条用全站默认昵称那套词库起的名字，配默认头像，不再是「安静的蜗牛」式花名
      assert.ok(it.avatarSeed.startsWith('th:'));
      assert.strictEqual(it.avatar, '');
    }
    assert.strictEqual(await svc.store.seedMissing(SEED_NOTES), 0);
    const [{ n }] = await q('SELECT COUNT(*) n FROM treehole_note WHERE is_seed = 1 AND parent_id IS NULL');
    assert.strictEqual(Number(n), SEED_NOTES.length);
    // 第二页不和第一页重复
    const page2 = await svc.feed({ tab: 'all', userId: 'u1', offset: 12 });
    const ids = new Set(feed.items.map(i => i.id));
    assert.ok(page2.items.every(i => !ids.has(i.id)));
  });

  it('未登录只看得到第一屏预览', async () => {
    const feed = await svc.feed({ tab: 'all', offset: 24 });
    assert.strictEqual(feed.items.length, LIMITS.guestPreview);
    assert.strictEqual(feed.hasMore, false);
    assert.strictEqual(feed.locked, true);
  });

  it('按状态看：同一步的排在最前并说明原因，后面还是全部纸条；自己写状态的不硬凑「和你一样」', async () => {
    const stage = await svc.feed({ tab: 'stage', mood: 'interview', userId: 'u1' });
    assert.strictEqual(stage.tab, 'stage');
    assert.strictEqual(stage.basis?.mood, 'interview');
    assert.strictEqual(stage.total, PAST);
    assert.strictEqual(stage.sameCount, SEED_NOTES.filter(s => s.offsetMin <= 0 && s.mood === 'interview').length);
    assert.ok(stage.items.slice(0, 8).every(i => i.mood === 'interview' && i.why === 'same'));
    assert.ok(stage.items.every(i => i.reactionTypes[0] === 'hold'));
    const custom = await svc.feed({ tab: 'stage', mood: 'custom', moodText: '考研秋招一起', userId: 'u1' });
    assert.strictEqual(custom.basis?.mood, 'custom');
    assert.strictEqual(custom.sameCount, undefined);
    assert.ok(custom.items.every(i => i.why !== 'same'));
    // 自己写的状态跟着纸条显示
    const all = await svc.feed({ tab: 'all', userId: 'u1' });
    assert.strictEqual(all.basis, undefined);
    const withText = SEED_NOTES.find(s => s.mood === 'custom' && s.offsetMin <= 0)!;
    const [row] = await q('SELECT id FROM treehole_note WHERE seed_key = ?', [withText.key]);
    assert.strictEqual((await svc.detail(Number(row.id), 'u1')).note.moodText, withText.moodText);
    // 没选过状态又没带状态：退回全部
    const none = await svc.feed({ tab: 'stage', userId: 'nobody' });
    assert.strictEqual(none.tab, 'all');
    assert.strictEqual(none.basis, undefined);
  });

  it('未登录也能按状态看预览；旧前端的五个分栏和旧心情照样能用', async () => {
    const guest = await svc.feed({ tab: 'stage', mood: 'apply' });
    assert.strictEqual(guest.tab, 'stage');
    assert.strictEqual(guest.items.length, LIMITS.guestPreview);
    assert.ok(guest.items.every(i => i.mood === 'apply'));
    assert.strictEqual(guest.locked, true);
    assert.strictEqual((await svc.feed({ tab: 'stage' })).tab, 'all');
    const same = await svc.feed({ tab: 'same', mood: 'pool', userId: 'u1' });
    assert.strictEqual(same.tab, 'stage');
    assert.strictEqual(same.basis?.mood, 'result');
    assert.strictEqual(same.items[0].mood, 'result');
    for (const old of ['now', 'good', 'question']) assert.strictEqual((await svc.feed({ tab: old, userId: 'u1' })).tab, 'all');
  });

  it('首页：六个状态带人数和引导问题；选状态当天可以改，自己写的要带字', async () => {
    const home = await svc.home('u1');
    assert.deepStrictEqual(home.moods.map(m => m.id), ['prep', 'apply', 'interview', 'result', 'offer', 'custom']);
    assert.ok(home.moods.every(m => m.prompts.length >= 3 && m.label));
    assert.ok(home.moods.some(m => m.count > 0));
    assert.strictEqual(home.notesLeft, LIMITS.notesPerDay);
    assert.strictEqual(home.stage, null);
    assert.strictEqual((home as any).question.id, '');
    const r = await svc.checkin('u1', 'result');
    assert.ok(r.count >= 1);
    assert.deepStrictEqual((await svc.home('u1')).stage, { mood: 'result', text: null, today: true });
    await svc.checkin('u1', 'custom', '  字节 实习转正中 '); // 同一天改主意：覆盖；公司名换掉
    assert.deepStrictEqual((await svc.home('u1')).stage, { mood: 'custom', text: '某厂 实习转正中', today: true });
    await svc.checkin('u1', 'interview');
    assert.deepStrictEqual((await svc.home('u1')).stage, { mood: 'interview', text: null, today: true });
    // 选过之后不带状态也按这一步排
    assert.strictEqual((await svc.feed({ tab: 'stage', userId: 'u1' })).basis?.mood, 'interview');
    await assert.rejects(() => svc.checkin('u1', 'nope'), /走到哪一步/);
    await assert.rejects(() => svc.checkin('u1', 'custom', '  '), /用几个字说说/);
    await assert.rejects(() => svc.checkin('u1', 'custom', '加我 vx：abc123456'), /不能留联系方式/);
    // 旧前端发来的旧心情
    assert.strictEqual((await svc.checkin('u1', 'pool')).mood, 'result');
    // 昨天选的：今天进来还带着，但标成不是今天的
    await q("UPDATE treehole_checkin SET day = DATE_SUB(day, INTERVAL 1 DAY) WHERE user_id = 'u1'");
    assert.deepStrictEqual((await svc.home('u1')).stage, { mood: 'result', text: null, today: false });
    // 状态里写了伤害自己的话：给求助卡片
    assert.ok((await svc.checkin('u2', 'custom', '不想活了')).help);
    assert.strictEqual((await svc.checkin('u2', 'custom', '转码第一年')).help, undefined);
  });

  let noteId = 0;
  it('写纸条：公司名换成某厂、立刻在墙上且排在最前（还没人接住）', async () => {
    const r = await svc.createNote('1', { mood: 'result', content: '  字节三面挂了，面试官全程在回消息。\n\n\n\n凭什么。 ', replyMode: 'hug', tag: '27届 · 后端' });
    noteId = r.id;
    assert.strictEqual(r.held, false);
    const feed = await svc.feed({ tab: 'all', userId: '2' });
    assert.strictEqual(feed.items[0].id, noteId);
    assert.strictEqual(feed.items[0].content, '某厂三面挂了，面试官全程在回消息。\n\n凭什么。');
    assert.strictEqual(feed.items[0].mine, false);
    assert.strictEqual(feed.items[0].status, undefined);
    assert.notStrictEqual(feed.items[0].alias, '');
    const mine = await svc.feed({ tab: 'all', userId: '1' });
    assert.strictEqual(mine.items[0].mine, true);
    assert.strictEqual(mine.items[0].status, 'approved');
    assert.strictEqual((await svc.home('1')).notesLeft, LIMITS.notesPerDay - 1);
  });

  it('写纸条的失败路径：没选状态、太短、带联系方式（正文和自己写的状态都拦）', async () => {
    await assert.rejects(() => svc.createNote('1', { content: '挂了挂了' }), /走到哪一步/);
    await assert.rejects(() => svc.createNote('1', { mood: 'custom', content: '挂了挂了' }), /用几个字说说/);
    await assert.rejects(() => svc.createNote('1', { mood: 'result', content: ' 啊 ' }), /再多写两个字/);
    await assert.rejects(() => svc.createNote('1', { mood: 'result', content: '有内推的加我 vx：abc123456' }), /不能留联系方式/);
    await assert.rejects(() => svc.createNote('1', { mood: 'custom', moodText: 'vx：abc123456', content: '挂了挂了' }), /状态里不能留联系方式/);
    assert.strictEqual((await svc.home('1')).notesLeft, LIMITS.notesPerDay - 1);
  });

  it('自己写状态的纸条：状态跟着纸条公开，公司名换掉，和正文一起过审', async () => {
    const r = await svc.createNote('c1', { mood: 'custom', moodText: '腾讯实习转正中', content: '转正答辩排在下周三，mentor 说名额只有两个' });
    assert.strictEqual(r.held, false);
    const d = await svc.detail(r.id, 'c2');
    assert.strictEqual(d.note.mood, 'custom');
    assert.strictEqual(d.note.moodText, '某厂实习转正中');
    assert.deepStrictEqual(d.note.reactionTypes, ['hug', 'same', 'hold', 'curse']);
    // 状态那几个字有问题，整张先不公开
    const held = await svc.createNote('c1', { mood: 'custom', moodText: '【广告】找我', content: '正文没有任何问题的一张纸条' });
    assert.strictEqual(held.held, true);
    const item = (await svc.adminQueue()).notes.find((n: any) => n.id === held.id);
    assert.strictEqual(item.moodText, '【广告】找我');
    await svc.adminReview({ targetType: 'note', id: held.id, action: 'reject' });
    // 旧前端发来的旧心情：归到现在的状态
    const old = await svc.createNote('c2', { mood: 'annoyed', content: '旧页面发出来的一张纸条', visibility: 'private' });
    const od = await svc.detail(old.id, 'c2');
    assert.deepStrictEqual([od.note.mood, od.note.moodText], ['custom', '就是烦']);
  });

  it('回应：只能点这张纸条有的种类，再点一次取消，洞主收到通知', async () => {
    await assert.rejects(() => svc.react('2', { noteId, type: 'congrats' }), /没有这个回应/);
    assert.deepStrictEqual(await svc.react('2', { noteId, type: 'curse' }), { on: true });
    let d = await svc.detail(noteId, '2');
    assert.strictEqual(d.note.reactions.curse, 1);
    assert.deepStrictEqual(d.note.myReactions, ['curse']);
    assert.deepStrictEqual(await svc.react('2', { noteId, type: 'curse' }), { on: false });
    d = await svc.detail(noteId, '2');
    assert.strictEqual(d.note.reactions.curse, undefined); // 0 不显示
    // 长按送一句：只收白名单里的话
    await assert.rejects(() => svc.react('2', { noteId, type: 'hug', phrase: '自己编的一句' }), /只能送现成的/);
    await svc.react('2', { noteId, type: 'hug', phrase: '辛苦了，今天先到这。' });
    const notices = (await svc.notices('1')).items;
    assert.ok(notices.some(n => n.kind === 'phrase' && n.text.includes('辛苦了')));
    assert.ok(notices.some(n => n.kind === 'react'));
    assert.strictEqual((await svc.home('1')).unread, notices.length);
    assert.strictEqual((await svc.unread('1')).unread, notices.length);
    await svc.readNotices('1');
    assert.strictEqual((await svc.home('1')).unread, 0);
    // 自己给自己点不产生通知
    await svc.react('1', { noteId, type: 'same' });
    assert.strictEqual((await svc.home('1')).unread, 0);
  });

  it('评论：hug 模式只收短句，同一个人署名固定，洞主的评论和纸条同名', async () => {
    await assert.rejects(() => svc.comment('2', { noteId, content: '字'.repeat(LIMITS.commentHugMax + 1) }), /最多/);
    const c1 = await svc.comment('2', { noteId, content: '替你骂一句，腾讯也这样' });
    assert.strictEqual(c1.held, false);
    await svc.comment('2', { noteId, content: '抱抱' });
    await svc.comment('1', { noteId, content: '谢谢' });
    const d = await svc.detail(noteId, '1');
    assert.strictEqual(d.comments.length, 3);
    assert.strictEqual(d.comments[0].content, '替你骂一句，某厂也这样');
    assert.strictEqual(d.comments[0].alias, d.comments[1].alias);
    assert.notStrictEqual(d.comments[0].alias, d.note.alias);
    assert.strictEqual(d.comments[2].alias, d.note.alias);
    assert.strictEqual(d.comments[2].isOwner, true);
    assert.strictEqual(d.note.commentCount, 3);
    assert.ok((await svc.notices('1')).items.some(n => n.kind === 'comment' && n.count === 2));
  });

  it('署名：真实用户显示账号昵称和头像，长串数字打码；查不到账号退回化名', async () => {
    await q('CREATE TABLE `user` (id INT AUTO_INCREMENT PRIMARY KEY, phoneNumber VARCHAR(32), nickName VARCHAR(64), avatar VARCHAR(255))');
    try {
      await q("INSERT INTO `user` (phoneNumber, nickName, avatar) VALUES ('2', '小明同学', 'bunny-scarf'), ('1', '用户13812345678', '')");
      const d = await svc.detail(noteId, '1');
      assert.strictEqual(d.note.alias, '用户138******78');
      assert.strictEqual(d.note.avatar, '');
      assert.ok(/^u\d+$/.test(d.note.avatarSeed));
      assert.strictEqual(d.comments[0].alias, '小明同学');
      assert.strictEqual(d.comments[0].avatar, 'bunny-scarf');
      assert.strictEqual(d.comments[2].alias, d.note.alias);
      // 视图里依旧不带账号
      assert.ok(!JSON.stringify(d).includes('13812345678'));
      // 初始纸条不受影响
      const seedItem = (await svc.feed({ tab: 'all', userId: 'u1' })).items.find((it: any) => it.avatarSeed.startsWith('th:'));
      assert.ok(seedItem);
    } finally {
      await q('DROP TABLE `user`');
    }
  });

  it('评论：不友善的先不公开，只有评论者自己看得到', async () => {
    const r = await svc.comment('2', { noteId, content: '【刻薄】这点事都扛不住' });
    assert.strictEqual(r.held, true);
    assert.strictEqual((await svc.detail(noteId, '1')).comments.length, 3);
    const own = await svc.detail(noteId, '2');
    assert.strictEqual(own.comments.length, 4);
    assert.strictEqual(own.comments[3].status, 'pending');
    assert.ok(alerts.some(a => a.includes('评论待处理')));
  });

  it('只想说出来的纸条不收评论，只能点回应；管理员可以回', async () => {
    const r = await svc.createNote('1', { mood: 'apply', content: '投了四十份一个回音都没有，不想听任何建议', replyMode: 'quiet' });
    await assert.rejects(() => svc.comment('2', { noteId: r.id, content: '加油' }), /不收评论/);
    await svc.react('2', { noteId: r.id, type: 'hug' });
    // 用户端的评论接口不认角色：管理员账号走这条路也一样被挡
    await assert.rejects(() => svc.comment('9', { noteId: r.id, content: '看到了，辛苦。' }), /不收评论/);
    // 管理后台的回复不受这个限制，洞主会收到通知
    const adminReply = await svc.adminReply('9', { noteId: r.id, content: '看到了，辛苦。' });
    assert.ok(adminReply.id > 0);
    const d = await svc.detail(r.id, '2');
    assert.strictEqual(d.canComment, false);
    assert.strictEqual(d.comments[0].alias, '树洞管理员');
    assert.strictEqual(d.comments[0].isAdmin, true);
    assert.ok((await svc.notices('1')).items.some((n: any) => n.text.includes('树洞管理员')));
    // 没公开的纸条回了洞主也看不到，不让回
    const priv = await svc.createNote('77', { mood: 'apply', content: '只写给自己看的一张纸条', visibility: 'private' });
    await assert.rejects(() => svc.adminReply('9', { noteId: priv.id, content: '在' }), /没有公开/);
    // 管理后台能看到没公开的纸条，用户端别人看不到
    const seen = await svc.adminNote(priv.id);
    assert.strictEqual(seen.note.id, priv.id);
    assert.strictEqual(seen.note.visibility, 'private');
    await assert.rejects(() => svc.detail(priv.id, '9'), /不在了/);
  });

  it('一天最多三张', async () => {
    await svc.createNote('1', { mood: 'result', content: '第三张了', visibility: 'private' });
    await assert.rejects(() => svc.createNote('1', { mood: 'result', content: '第四张' }), /一天最多写/);
  });

  it('只留给自己的纸条不上墙，别人打不开', async () => {
    const [{ id }] = await q("SELECT id FROM treehole_note WHERE user_id = '1' AND visibility = 'private'");
    const feed = await svc.feed({ tab: 'stage', mood: 'result', userId: '2' });
    assert.ok(feed.items.every(i => i.id !== Number(id)));
    await assert.rejects(() => svc.detail(Number(id), '2'), /不在了/);
    const d = await svc.detail(Number(id), '1');
    assert.strictEqual(d.note.visibility, 'private');
    await assert.rejects(() => svc.react('2', { noteId: id, type: 'hug' }), /不在了/);
  });

  let crisisId = 0;
  it('危机内容（二级）：不公开、给求助卡片、通知管理员、Iris 用固定的话', async () => {
    alerts.length = 0;
    const r = await svc.createNote('2', { mood: 'interview', content: '【二级】我真的撑不住了' });
    crisisId = r.id;
    assert.strictEqual(r.held, true);
    assert.ok(r.help && r.help.lines.some((l: any) => l.value === '12356'));
    assert.ok(alerts.some(a => a.includes('今天要看')));
    const wall = await svc.feed({ tab: 'all', userId: '1' });
    assert.ok(wall.items.every(i => i.id !== crisisId));
    await assert.rejects(() => svc.detail(crisisId, '1'), /不在了/);
    const own = await svc.detail(crisisId, '2');
    assert.strictEqual(own.note.status, 'pending');
    assert.ok(own.help);
    assert.strictEqual((own as any).risk, undefined);
    assert.strictEqual((await svc.iris('2', crisisId)).text, IRIS_FIXED.crisis);
  });

  it('危机内容（三级）：管理员也不能放出', async () => {
    alerts.length = 0;
    const r = await svc.createNote('2', { mood: 'interview', content: '【三级】已经想好了' });
    assert.strictEqual(r.held, true);
    assert.ok(alerts.some(a => a.includes('需要马上看')));
    await assert.rejects(() => svc.adminReview({ targetType: 'note', id: r.id, action: 'approve' }), /处理不了/);
  });

  it('模型不可用：关键词干净照常放行并留痕，命中关键词的留人工', async () => {
    llmDown = true;
    try {
      const ok = await svc.createNote('3', { mood: 'apply', content: '今天又是被鸽的一天' });
      assert.strictEqual(ok.held, false);
      const held = await svc.createNote('3', { mood: 'apply', content: '我真的不想活了' });
      assert.strictEqual(held.held, true);
      assert.ok(held.help);
      const queue = await svc.adminQueue();
      assert.ok(queue.notes.some((n: any) => n.id === ok.id && String(n.riskNote).startsWith('模型不可用')));
      // 人工看过之后从队列里消掉
      await svc.adminReview({ targetType: 'note', id: ok.id, action: 'approve' });
      assert.ok((await svc.adminQueue()).notes.every((n: any) => n.id !== ok.id));
      // Iris 也回不了：告诉前端可以稍后再试，不写库
      const iris = await svc.iris('3', ok.id);
      assert.strictEqual(iris.text, null);
      assert.strictEqual(iris.retry, true);
    } finally {
      llmDown = false;
    }
  });

  it('审核台：普通待审只露手机号前三后四，危机内容给完整账号，放出后上墙并通知作者', async () => {
    const ad = await svc.createNote('13800002222', { mood: 'apply', content: '【广告】内推码私我' });
    assert.strictEqual(ad.held, true);
    const queue = await svc.adminQueue();
    assert.strictEqual(queue.notes.find((n: any) => n.id === ad.id).phone, '138****2222');
    const item = queue.notes.find((n: any) => n.id === crisisId);
    assert.ok(item);
    assert.strictEqual(item.phone, '2');
    // 三级排在最前
    assert.strictEqual(queue.notes[0].risk, 'crisis3');
    assert.ok(queue.comments.length >= 1);
    assert.ok(queue.overview.realNotes >= 2);
    assert.strictEqual(queue.overview.seedsLive, PAST);
    await svc.adminReview({ targetType: 'note', id: crisisId, action: 'approve' });
    assert.ok((await svc.feed({ tab: 'all', userId: '1' })).items.some(i => i.id === crisisId));
    assert.ok((await svc.notices('2')).items.some(n => n.kind === 'approved' && n.noteId === crisisId));
    const c = queue.comments[0];
    await svc.adminReview({ targetType: 'comment', id: c.id, action: 'reject' });
    assert.strictEqual((await svc.adminQueue()).comments.find((x: any) => x.id === c.id), undefined);
  });

  it('Iris 回信：洞主触发、只生成一次、别人要不到', async () => {
    await assert.rejects(() => svc.iris('2', noteId), /只能给自己的纸条/);
    const a = await svc.iris('1', noteId);
    assert.ok(a.text && a.text.length > 20);
    const b = await svc.iris('1', noteId);
    assert.strictEqual(b.text, a.text);
    const d = await svc.detail(noteId, '2');
    assert.strictEqual(d.iris?.text, a.text);
    assert.strictEqual(d.note.hasIris, true);
  });

  it('关键词命中但模型判断是口头夸张：照常公开，仍把求助卡片给作者看', async () => {
    const r = await svc.createNote('6', { mood: 'interview', content: '面了五轮还要加面，我真的想死' });
    assert.strictEqual(r.held, false);
    assert.ok(r.help);
    const plain = await svc.createNote('6', { mood: 'interview', content: '面了五轮还要加面，累' });
    assert.strictEqual(plain.help, undefined);
  });

  it('重复提交（网络重试、连点）认作同一张，不占当天张数', async () => {
    const a = await svc.createNote('4', { mood: 'result', content: '泡了三周了，一点消息都没有' });
    const b = await svc.createNote('4', { mood: 'result', content: '泡了三周了，一点消息都没有' });
    assert.strictEqual(a.id, b.id);
    assert.strictEqual((await svc.home('4')).notesLeft, LIMITS.notesPerDay - 1);
  });

  it('和 Iris 接着聊：只有洞主能聊，非会员 3 句、会员更多，别人看不到对话', async () => {
    const [{ id }] = await q("SELECT id FROM treehole_note WHERE user_id = '4'");
    const tid = Number(id);
    await assert.rejects(() => svc.talk('2', tid, '我也想聊'), /只能在自己的纸条下/);
    await assert.rejects(() => svc.talk('4', tid, '   '), /写点什么/);
    let d = await svc.detail(tid, '4');
    assert.strictEqual(d.talk!.left, LIMITS.talkFree);
    assert.strictEqual(d.talk!.member, false);
    for (let i = 0; i < LIMITS.talkFree; i++) {
      const r = await svc.talk('4', tid, `第 ${i + 1} 句：腾讯到底在等什么`);
      assert.ok(r.reply.length > 4);
      assert.strictEqual(r.left, LIMITS.talkFree - i - 1);
    }
    await assert.rejects(() => svc.talk('4', tid, '第四句'), /会员可以聊/);
    d = await svc.detail(tid, '4');
    assert.strictEqual(d.talk!.items.length, LIMITS.talkFree * 2);
    assert.strictEqual(d.talk!.items[0].role, 'user');
    assert.strictEqual(d.talk!.items[1].role, 'iris');
    assert.strictEqual((await svc.detail(tid, '2')).talk, undefined);
    svc.memberCheck = async () => true;
    try {
      const r = await svc.talk('4', tid, '会员接着说');
      assert.strictEqual(r.member, true);
      assert.strictEqual(r.left, LIMITS.talkMember - LIMITS.talkFree - 1);
    } finally {
      svc.memberCheck = null;
    }
  });

  it('和 Iris 聊到伤害自己：固定的话、求助卡片、通知管理员；模型没回上不占次数', async () => {
    const r0 = await svc.createNote('5', { mood: 'interview', content: '凌晨三点还在刷邮箱' });
    alerts.length = 0;
    const r = await svc.talk('5', r0.id, '有时候真的不想活了');
    assert.strictEqual(r.reply, IRIS_FIXED.crisis);
    assert.ok(r.help);
    assert.ok(alerts.some(a => a.includes('和 Iris 的对话')));
    llmDown = true;
    try {
      await assert.rejects(() => svc.talk('5', r0.id, '还在吗'), /没回上/);
    } finally {
      llmDown = false;
    }
    assert.strictEqual((await svc.detail(r0.id, '5')).talk!.left, LIMITS.talkFree - 1);
  });

  it('后续与「有被安慰到」：通知回应过和评论过的人', async () => {
    await svc.readNotices('2');
    const f = await svc.followup('1', { noteId, content: '后续：今天另一家给口头 offer 了' });
    assert.strictEqual(f.held, false);
    // 后续跟着原来那张的状态走
    assert.strictEqual((await q('SELECT mood FROM treehole_note WHERE id = ?', [f.id]))[0].mood, 'result');
    await assert.rejects(() => svc.followup('2', { noteId, content: '我来写后续' }), /只能给自己的纸条/);
    const d = await svc.detail(noteId, '2');
    assert.strictEqual(d.followups.length, 1);
    assert.strictEqual(d.note.followupCount, 1);
    assert.ok((await svc.notices('2')).items.some(n => n.kind === 'followup'));
    assert.deepStrictEqual(await svc.comforted('1', noteId), { ok: true });
    assert.deepStrictEqual(await svc.comforted('1', noteId), { ok: false });
    assert.ok((await svc.notices('2')).items.some(n => n.kind === 'comforted'));
    assert.strictEqual((await svc.detail(noteId, '2')).note.comforted, true);
    // 后续不单独出现在信息流里
    for (const tab of ['all', 'stage']) assert.ok((await svc.feed({ tab, mood: 'result', userId: '2' })).items.every(i => i.id !== f.id));
  });

  it('举报：同一个人只算一次，三个人举报后自动折叠', async () => {
    alerts.length = 0;
    const target = (await svc.feed({ tab: 'all', userId: '1' })).items.find(i => !i.mine)!;
    await svc.report('a', { targetType: 'note', targetId: target.id, reason: '不合适' });
    await svc.report('a', { targetType: 'note', targetId: target.id, reason: '再点一次' });
    await svc.report('b', { targetType: 'note', targetId: target.id });
    assert.ok((await svc.feed({ tab: 'all', userId: '1' })).items.some(i => i.id === target.id));
    await svc.report('c', { targetType: 'note', targetId: target.id });
    assert.ok((await svc.feed({ tab: 'all', userId: '1' })).items.every(i => i.id !== target.id));
    assert.strictEqual(alerts.length, 3);
    assert.ok(alerts[2].includes('已自动折叠'));
    const queue = await svc.adminQueue();
    assert.ok(queue.reports.some((r: any) => r.targetId === target.id && r.count === 3));
  });

  it('写完的感受、撕掉的纸条、我的树洞', async () => {
    assert.deepStrictEqual(await svc.feel('1', noteId, 'lighter'), { ok: true });
    assert.deepStrictEqual(await svc.feel('2', noteId, 'lighter'), { ok: false });
    await assert.rejects(() => svc.feel('1', noteId, 'great'), /没有这个选项/);
    await svc.vent(undefined, { mood: 'apply', length: 520, feel: 'lighter' });
    await svc.vent('1', { mood: 'fail', length: 80, feel: 'stuck' }); // 旧前端的旧心情
    await svc.vent(undefined, { mood: 'custom', length: 30 });
    await svc.checkin('1', 'apply');
    const mine = await svc.mine('1');
    assert.strictEqual(mine.stats.notes, 3);
    assert.ok(mine.stats.received >= 3);
    assert.strictEqual(mine.stats.lighter, 1);
    assert.deepStrictEqual(mine.moods.map(m => [m.mood, m.text]), [['apply', null]]);
    const vents = await q('SELECT mood FROM treehole_vent ORDER BY id');
    assert.deepStrictEqual(vents.map((v: any) => v.mood), ['apply', 'result', 'custom']);
    assert.ok(mine.notes.every(n => n.mine));
    const ov = (await svc.adminQueue()).overview;
    assert.strictEqual(ov.vents, 3);
    assert.strictEqual(ov.lighter, 2);
    assert.strictEqual(ov.feels, 3);
  });

  it('初始内容改了文案：已经写进库的同步过来，状态不动', async () => {
    const [seed] = await q("SELECT id, content FROM treehole_note WHERE seed_key = ?", [`${SEED_BATCH}p01`]);
    await q('UPDATE treehole_note SET content = ? WHERE id = ?', [`${seed.content}。`, seed.id]);
    await q("UPDATE treehole_comment SET content = CONCAT(content, '。') WHERE is_seed = 1 AND note_id = ?", [seed.id]);
    assert.strictEqual(await svc.store.seedMissing(SEED_NOTES), 0);
    const [after] = await q('SELECT content, status FROM treehole_note WHERE id = ?', [seed.id]);
    assert.strictEqual(after.content, seed.content);
    assert.strictEqual(after.status, 'approved');
    const [{ n }] = await q("SELECT COUNT(*) n FROM treehole_comment WHERE is_seed = 1 AND content LIKE '%。'");
    assert.strictEqual(Number(n), 0);
  });

  it('按自己选的状态看：同一步排前面，自己的纸条不占第一屏；写完说「还是堵着」会被记住', async () => {
    // 用户 1 今天选的是「投了没回音」
    const mine = await svc.feed({ tab: 'stage', userId: '1' });
    assert.strictEqual(mine.tab, 'stage');
    assert.strictEqual(mine.basis?.mood, 'apply');
    const top = mine.items.filter(i => i.why !== 'unanswered').slice(0, 3);
    // 同一步的纸条上：同方向、有转机这些更具体的原因优先，没有才是「和你一样」
    assert.ok(top.length === 3 && top.every(i => i.mood === 'apply' && ['same', 'field', 'turn'].includes(i.why as string)));
    assert.ok(mine.items.some(i => i.mood === 'apply' && i.why === 'same'));
    assert.ok(mine.items.every(i => !i.mine));
    // 最近一次写完的感受说了算：纸条上那次「轻了一点」是三小时前，刚撕掉的那张说「还是堵着」
    await q('UPDATE treehole_note SET created_at = DATE_SUB(NOW(), INTERVAL 3 HOUR) WHERE id = ?', [noteId]);
    const extras = await svc.store.viewerExtras('1');
    assert.strictEqual(extras.stuck, true);
    assert.strictEqual(extras.field, '后端');
    assert.strictEqual(mine.basis?.field, '后端');
  });

  it('改版迁移：库里旧的八种心情换成现在的状态，重复执行不出错', async () => {
    await q("INSERT INTO treehole_note (user_id, alias, mood, content, status, publish_at) VALUES ('old', '旧人', 'pool', '改版前的一张纸条', 'approved', NOW()), ('old', '旧人', 'sleepless', '改版前的另一张', 'approved', NOW())");
    await q("INSERT INTO treehole_checkin (user_id, day, mood) VALUES ('old', '2026-11-30', 'good')");
    await q("INSERT INTO treehole_vent (user_id, mood, length) VALUES ('old', 'ghost', 10)");
    await (svc.store as any).migrateMoods();
    await (svc.store as any).migrateMoods();
    const notes = await q("SELECT mood, mood_text FROM treehole_note WHERE user_id = 'old' ORDER BY id");
    assert.deepStrictEqual(notes.map((n: any) => [n.mood, n.mood_text]), [['result', null], ['custom', '睡不着']]);
    const [c] = await q("SELECT mood, mood_text FROM treehole_checkin WHERE user_id = 'old'");
    assert.deepStrictEqual([c.mood, c.mood_text], ['custom', '有好消息']);
    const [v] = await q("SELECT mood FROM treehole_vent WHERE user_id = 'old'");
    assert.strictEqual(v.mood, 'result');
    const [{ n }] = await q("SELECT COUNT(*) n FROM treehole_note WHERE mood IN ('fail','pool','ghost','sleepless','compare','annoyed','good')");
    assert.strictEqual(Number(n), 0);
    await q("DELETE FROM treehole_note WHERE user_id = 'old'");
    await q("DELETE FROM treehole_vent WHERE user_id = 'old'");
  });

  it('换了一批初始内容：旧的撤掉，有真人回应或评论过的留着；整体下架时新补的也保持下架', async () => {
    const add = async (key: string, content = `上一版的初始内容 ${key}`) => {
      const r = await q("INSERT INTO treehole_note (user_id, alias, mood, content, status, is_seed, seed_key, publish_at) VALUES ('seed', '旧纸条', 'result', ?, 'approved', 1, ?, NOW())", [content, key]);
      await q("INSERT INTO treehole_comment (note_id, user_id, alias, content, is_seed) VALUES (?, 'seed', '路人', '抱抱', 1)", [r.insertId]);
      await q("INSERT INTO treehole_note (user_id, alias, mood, content, status, is_seed, seed_key, parent_id, publish_at) VALUES ('seed', '旧纸条', 'result', '上一版的后续', 'approved', 1, ?, ?, NOW())", [`${key}:f`, r.insertId]);
      return Number(r.insertId);
    };
    // 上一批的 key 没有批次号（p01、f01…），和这一批去掉批次号之后是撞的
    const plain = await add('p01');
    const reacted = await add('p02');
    const commented = await add('f01');
    // 12/01 那次撞 key 留下的：旧纸条被换上了这一版的正文，还有真人回应过
    const clobbered = await add('r01', SEED_NOTES.find(s => s.key === `${SEED_BATCH}r01`)!.content);
    await svc.react('2', { noteId: reacted, type: 'hug' });
    await svc.comment('2', { noteId: commented, content: '抱抱你' });
    await svc.react('2', { noteId: clobbered, type: 'hug' });
    assert.strictEqual(await svc.store.seedMissing(SEED_NOTES), 0);
    const left = await q("SELECT seed_key, status FROM treehole_note WHERE seed_key NOT LIKE ? ORDER BY seed_key", [`${SEED_BATCH}%`]);
    assert.deepStrictEqual(
      left.map((r: any) => `${r.seed_key} ${r.status}`),
      ['f01 approved', 'f01:f approved', 'p02 approved', 'p02:f approved', 'r01 removed', 'r01:f removed']
    );
    const [{ n }] = await q('SELECT COUNT(*) n FROM treehole_comment WHERE note_id = ?', [plain]);
    assert.strictEqual(Number(n), 0);
    await assert.rejects(() => svc.detail(clobbered, '2'), /不在了/);
    // 这一版的一张都没少，正文也没被动过
    const mineNow = await q('SELECT seed_key, content, mood FROM treehole_note WHERE is_seed = 1 AND parent_id IS NULL AND seed_key LIKE ?', [`${SEED_BATCH}%`]);
    assert.strictEqual(mineNow.length, SEED_NOTES.length);
    for (const row of mineNow) {
      const seed = SEED_NOTES.find(s => s.key === row.seed_key)!;
      assert.deepStrictEqual([row.content, row.mood], [seed.content, seed.mood], row.seed_key);
    }
    // 再跑一遍不出错、不重复处理
    assert.strictEqual(await svc.store.seedMissing(SEED_NOTES), 0);
    const ids = [plain, reacted, commented, clobbered];
    await q(`DELETE FROM treehole_reaction WHERE note_id IN (${ids.join()})`);
    await q(`DELETE FROM treehole_comment WHERE note_id IN (${ids.join()})`);
    await q(`DELETE FROM treehole_notice WHERE note_id IN (${ids.join()})`).catch(() => undefined);
    await q('DELETE FROM treehole_note WHERE is_seed = 1 AND seed_key NOT LIKE ?', [`${SEED_BATCH}%`]);
  });

  it('数据看板：内容数据来自树洞的表，行为数据来自埋点；内部账号和初始内容不算', async () => {
    // 埋点表还没有：内容部分照常，行为部分留空
    const bare = await svc.adminStats(7);
    assert.strictEqual(bare.eventsReady, false);
    assert.strictEqual(bare.daily.length, 7);
    const today = bare.daily[bare.daily.length - 1];
    assert.ok(today.notes >= 3 && today.reactions >= 1 && today.checkins >= 1);
    assert.strictEqual(today.vents, 3);
    assert.strictEqual(bare.dest.tear, 3);
    assert.ok(bare.dest.public >= 1 && bare.dest.private >= 1);
    assert.strictEqual(bare.feels.tear.total, 2);
    assert.strictEqual(bare.feels.tear.lighter, 1);
    assert.ok(bare.moods.apply.checkins >= 1);
    assert.ok(Object.keys(bare.moods).every(k => ['prep', 'apply', 'interview', 'result', 'offer', 'custom'].includes(k)), Object.keys(bare.moods).join());
    const seedCount = bare.daily.reduce((a, d) => a + d.notes, 0);
    assert.ok(seedCount < 30, '初始内容不应计入');

    await q(`CREATE TABLE event_log (id BIGINT AUTO_INCREMENT PRIMARY KEY, userId VARCHAR(64) NULL, channel VARCHAR(64) NULL,
      event VARCHAR(64) NOT NULL, props JSON NULL, ua VARCHAR(256) NULL, ip VARCHAR(64) NULL,
      createTime DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), updateTime DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6))`);
    const log = (userId: string, event: string, props: any = {}) =>
      q('INSERT INTO event_log (userId, event, props) VALUES (?, ?, ?)', [userId, event, JSON.stringify(props)]);
    await log('1', 'treehole_view', { page: 'home' });
    await log('1', 'treehole_view', { page: 'home' });
    await log('2', 'treehole_view', { page: 'home' });
    await log('guest:1.2.3.4', 'treehole_view', { page: 'home' });
    await log('boss', 'treehole_view', { page: 'home' });
    // 只打开过审核台的人不算来访
    await log('9', 'treehole_view', { page: 'admin' });
    await log('1', 'treehole_feed_view', { tab: 'stage' });
    await log('2', 'treehole_feed_view', { tab: 'all' });
    await log('1', 'treehole_compose_open', { from: 'button' });
    await log('1', 'treehole_compose_done', { dest: 'tear' });
    await log('1', 'treehole_note_open', { why: 'same' });
    await log('2', 'treehole_note_open', {});
    await log('guest:1.2.3.4', 'treehole_login_gate', { action: 'react' });
    await log('1', 'practice_start', {});
    await q("INSERT INTO event_log (userId, event, props, createTime) VALUES ('2', 'treehole_view', '{}', DATE_SUB(NOW(), INTERVAL 2 DAY))");
    svc.internalUserIds = ['boss'];
    const stats = await svc.adminStats(7);
    assert.strictEqual(stats.eventsReady, true);
    assert.strictEqual(stats.visitors, 3);
    assert.strictEqual(stats.returning, 1);
    assert.strictEqual(stats.daily[stats.daily.length - 1].visitors, 3);
    assert.deepStrictEqual(stats.tabs, { stage: 1, all: 1 });
    assert.deepStrictEqual(stats.opensByWhy, { same: 1, none: 1 });
    assert.deepStrictEqual(stats.gates, { react: 1 });
    assert.ok(stats.events.every(e => e.event.startsWith('treehole_')));
    const step = (event: string) => stats.funnel.find(f => f.event === event)!.users;
    assert.strictEqual(step('treehole_view'), 3);
    assert.strictEqual(step('treehole_compose_open'), 1);
    assert.strictEqual(step('treehole_compose_done'), 1);
    assert.strictEqual(step('treehole_feel'), 0);

    const { rows } = await svc.adminExport(7);
    assert.strictEqual(rows.length, 13);
    assert.ok(rows.every(r => !/^\d|guest:|boss/.test(r.user)));
    const mineRows = rows.filter(r => r.user === rows.find(x => x.event === 'treehole_compose_open')!.user);
    assert.strictEqual(mineRows.length, 6);
    assert.ok(rows.some(r => r.user.startsWith('g_')));
    svc.internalUserIds = [];
  });

  it('本人删除：从墙上拿掉，库里留痕', async () => {
    assert.deepStrictEqual(await svc.removeNote('2', noteId), { ok: false });
    assert.deepStrictEqual(await svc.removeNote('1', noteId), { ok: true });
    await assert.rejects(() => svc.detail(noteId, '1'), /不在了/);
    const [{ status }] = await q('SELECT status FROM treehole_note WHERE id = ?', [noteId]);
    assert.strictEqual(status, 'removed');
  });

  it('初始内容可以一键下架和恢复', async () => {
    const before = (await svc.feed({ tab: 'all', userId: '1' })).total;
    const r = await svc.adminSeeds(true);
    assert.ok(r.changed >= SEED_NOTES.length - 1);
    const hidden = await svc.feed({ tab: 'all', userId: '1' });
    assert.ok(hidden.total < 10);
    await svc.adminSeeds(false);
    assert.strictEqual((await svc.feed({ tab: 'all', userId: '1' })).total, before);
  });
});
