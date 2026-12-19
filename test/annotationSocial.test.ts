import * as assert from 'assert';
import { AnnotationService, noteLink } from '../src/service/annotation';
import {
  AnnotationSocialStore,
  lineKey,
} from '../src/service/annotation/social';
import { NoticeStore } from '../src/service/notice/store';

describe('划线社交：纯函数', () => {
  it('同一句话前后多空格也算同一句', () => {
    assert.strictEqual(
      lineKey('上下文 不是记忆'),
      lineKey(' 上下文不是\n记忆 ')
    );
    assert.notStrictEqual(lineKey('上下文不是记忆'), lineKey('上下文是记忆'));
  });

  it('消息跳转只认本站路径', () => {
    assert.strictEqual(
      noteLink('/knowledge?activeKey=a', 3),
      '/knowledge?activeKey=a#note-3'
    );
    assert.strictEqual(noteLink('/knowledge#old', 3), '/knowledge#note-3');
    assert.strictEqual(noteLink('//evil.com', 3), '');
    assert.strictEqual(noteLink('https://evil.com', 3), '');
    assert.strictEqual(noteLink('/a"><script>', 3), '');
  });
});

/** 对着真 MySQL：可见性、赞、回复、通知、举报、删除。本地没有库时整组跳过。 */
describe('划线社交（真 MySQL）', function () {
  this.timeout(60000);
  let conn: any;
  let q: (sql: string, params?: any[]) => Promise<any>;
  const dbName = `annotation_social_${Date.now()}`;
  let notices: NoticeStore;
  const A = '13800000001';
  const B = '13800000002';
  const C = '13800000003';
  const alerts: string[] = [];
  const users = [
    { id: 1, phoneNumber: A, nickName: '小A', avatar: '', profilePublic: true },
    { id: 2, phoneNumber: B, nickName: '13800000002', avatar: '' },
    { id: 3, phoneNumber: C, nickName: '小C', avatar: '' },
  ];

  /** 内存版 annotationModel：同时写进 article_annotation，给「今天写了多少」用 */
  function service() {
    const rows: any[] = (service as any).rows || ((service as any).rows = []);
    const s = new AnnotationService();
    (s as any).annotationModel = {
      find: async ({ where }) =>
        rows.filter(
          r => r.articleKey === where.articleKey && r.module === where.module
        ),
      findOneBy: async ({ id }) =>
        rows.find(r => String(r.id) === String(id)) || null,
      save: async (r: any) => {
        const res = await q(
          `INSERT INTO article_annotation (userId, type, articleKey, module, selectedText, noteContent, createTime)
           VALUES (?, ?, ?, ?, ?, ?, NOW())`,
          [
            r.userId,
            r.type,
            r.articleKey,
            r.module,
            r.selectedText,
            r.noteContent,
          ]
        );
        const row = { ...r, id: String(res.insertId), createTime: new Date() };
        rows.push(row);
        return row;
      },
      remove: async (r: any) => {
        rows.splice(rows.indexOf(r), 1);
      },
    };
    (s as any).userModel = {
      findOneBy: async ({ phoneNumber }) =>
        users.find(u => u.phoneNumber === phoneNumber),
      find: async () => users,
    };
    (s as any).publicProfileService = {
      profileSlugs: async (list: any[]) =>
        new Map(
          list
            .filter(u => u.profilePublic)
            .map(u => [u.phoneNumber, `slug${u.id}`])
        ),
    };
    (s as any).noticeService = {
      push: (p: any) => notices.push(p),
      retract: (p: string) => notices.retract(p),
    };
    s.socialStore = new AnnotationSocialStore(q);
    s.alert = async (subject: string) => {
      alerts.push(subject);
    };
    return s;
  }

  const base = {
    articleKey: 'k1',
    module: 'knowledge',
    prefixText: '',
    suffixText: '',
    path: '/knowledge?activeKey=k1',
  };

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
    await q(`CREATE TABLE article_annotation (
      id INT AUTO_INCREMENT PRIMARY KEY, userId VARCHAR(20), type VARCHAR(10),
      articleKey VARCHAR(100), module VARCHAR(20), selectedText TEXT, noteContent TEXT, createTime DATETIME)`);
    await q(
      `CREATE TABLE \`user\` (id INT PRIMARY KEY, phoneNumber VARCHAR(20), nickName VARCHAR(50))`
    );
    await q('INSERT INTO `user` VALUES (1, ?, ?), (2, ?, ?), (3, ?, ?)', [
      A,
      '小A',
      B,
      '13800000002',
      C,
      '小C',
    ]);
    notices = new NoticeStore(q);
  });

  after(async () => {
    if (conn) {
      await conn.query(`DROP DATABASE IF EXISTS \`${dbName}\``).catch(() => {});
      await conn.end().catch(() => {});
    }
  });

  let ideaA: any;
  let privB: any;

  it('写想法：仅自己可见的别人看不到，本人看得到；手机号昵称打码', async () => {
    ideaA = await service().createAnnotation(A, {
      ...base,
      type: 'note',
      selectedText: '上下文不是记忆',
      noteContent: '这句我想了很久',
    });
    privB = await service().createAnnotation(B, {
      ...base,
      type: 'note',
      selectedText: '上下文 不是记忆',
      noteContent: '自己留着看',
      private: true,
    });
    const guest = await service().getAnnotations('k1', 'knowledge');
    assert.deepStrictEqual(
      guest.map(i => i.id),
      [ideaA.id]
    );
    assert.strictEqual(guest[0].userId, '');
    assert.strictEqual(guest[0].slug, 'slug1');
    const mineB = await service().getAnnotations('k1', 'knowledge', B);
    assert.strictEqual(mineB.length, 2);
    const own = mineB.find(i => i.id === privB.id)!;
    assert.ok(own.mine && own.private);
    assert.strictEqual(own.nickName, '138******02');
    // 仅自己可见的那条不算「几人划过」里给别人看的
    assert.strictEqual(guest[0].lineCount, 1);
    // 私密的不通知「也划了」
    assert.strictEqual((await notices.list(A, {})).items.length, 0);
  });

  it('别人划了同一句：之前划过的人收到「也划了」，按天合并', async () => {
    await service().createAnnotation(C, {
      ...base,
      type: 'highlight',
      selectedText: '上下文不是记忆 ',
    });
    const { items } = await notices.list(A, {});
    assert.strictEqual(items.length, 1);
    assert.strictEqual(items[0].title, '小C 也划了你划过的这句');
    assert.strictEqual(
      items[0].link,
      `/knowledge?activeKey=k1#note-${ideaA.id}`
    );
    const list = await service().getAnnotations('k1', 'knowledge');
    assert.ok(list.every(i => i.lineCount === 2));
    // 同一个人再划一遍不再刷屏
    await service().createAnnotation(C, {
      ...base,
      type: 'highlight',
      selectedText: '上下文不是记忆',
    });
    assert.strictEqual(
      (await notices.list(A, {})).items[0].title,
      '小C 也划了你划过的这句'
    );
  });

  it('赞：再点取消；第一次赞才通知，取消再赞不重复', async () => {
    const s = service();
    let r = await s.toggleLike(B, 'note', Number(ideaA.id), base.path);
    assert.deepStrictEqual(r, { liked: true, count: 1 });
    r = await s.toggleLike(B, 'note', Number(ideaA.id), base.path);
    assert.deepStrictEqual(r, { liked: false, count: 0 });
    await s.toggleLike(B, 'note', Number(ideaA.id), base.path);
    const likes = (await notices.list(A, { category: 'like' })).items.filter(
      i => i.title.includes('赞')
    );
    assert.strictEqual(likes.length, 1);
    const view = (await s.getAnnotations('k1', 'knowledge', B)).find(
      i => i.id === ideaA.id
    )!;
    assert.strictEqual(view.likeCount, 1);
    assert.ok(view.liked);
    // 别人的私密想法赞不了
    await assert.rejects(s.toggleLike(C, 'note', Number(privB.id)), /不在了/);
  });

  it('回复：通知想法作者和被回复的人；联系方式拒收；危机内容先收起', async () => {
    const s = service();
    const r1 = await s.addReply(B, {
      annotationId: Number(ideaA.id),
      content: '同感',
      path: base.path,
    });
    assert.strictEqual(r1.nickName, '138******02');
    const r2 = await s.addReply(C, {
      annotationId: Number(ideaA.id),
      content: '我也是',
      replyToId: r1.id,
      path: base.path,
    });
    assert.strictEqual(r2.replyToName, '138******02');
    const aReplies = (await notices.list(A, { category: 'reply' })).items;
    assert.strictEqual(aReplies.length, 2);
    assert.strictEqual(
      (await notices.list(B, { category: 'reply' })).items[0].title,
      '小C 回复了你'
    );

    await assert.rejects(
      s.addReply(C, {
        annotationId: Number(ideaA.id),
        content: '加我 vx: abc12345',
      }),
      /联系方式/
    );
    const held = await s.addReply(C, {
      annotationId: Number(ideaA.id),
      content: '我真的不想活了',
    });
    assert.ok(held.held);
    assert.ok(alerts.some(a => a.includes('危机')));
    // 别人看不到在审的，本人看得到
    assert.strictEqual((await s.listReplies(Number(ideaA.id), B)).length, 2);
    assert.strictEqual((await s.listReplies(Number(ideaA.id), C)).length, 3);
    // 在审的不发通知
    assert.strictEqual(
      (await notices.list(A, { category: 'reply' })).items.length,
      2
    );
    const view = (await s.getAnnotations('k1', 'knowledge')).find(
      i => i.id === ideaA.id
    )!;
    assert.strictEqual(view.replyCount, 2);
  });

  it('删回复：作者或想法主人能删，删了收回通知；别人不行', async () => {
    const s = service();
    const [r1] = await s.listReplies(Number(ideaA.id), B);
    await assert.rejects(s.deleteReply(r1.id, C), /只能删除自己的回复/);
    await s.deleteReply(r1.id, A);
    assert.strictEqual((await s.listReplies(Number(ideaA.id), '')).length, 1);
    assert.strictEqual(
      (await notices.list(A, { category: 'reply' })).items.length,
      1
    );
  });

  it('举报：同一人只算一次，三个人举报就先收起', async () => {
    const s = service();
    const D = '13800000004';
    const E = '13800000005';
    await assert.rejects(
      s.report(A, 'note', Number(ideaA.id), ''),
      /不能举报自己/
    );
    await s.report(B, 'note', Number(ideaA.id), '广告');
    await s.report(B, 'note', Number(ideaA.id), '广告');
    await s.report(C, 'note', Number(ideaA.id), '');
    assert.strictEqual(
      (await s.getAnnotations('k1', 'knowledge')).some(i => i.id === ideaA.id),
      true
    );
    await s.report(D, 'note', Number(ideaA.id), '');
    assert.strictEqual(
      (await s.getAnnotations('k1', 'knowledge')).some(i => i.id === ideaA.id),
      false
    );
    // 作者自己还看得到，标了在审
    const own = (await s.getAnnotations('k1', 'knowledge', A)).find(
      i => i.id === ideaA.id
    )!;
    assert.ok(own.held);
    await assert.rejects(
      s.addReply(E, { annotationId: Number(ideaA.id), content: '路过' }),
      /不在了/
    );
  });

  it('管理后台：队列里有被举报的和危机词收起的，恢复 / 移除后出队；数据按天汇总', async () => {
    const s = service();
    const { items, overview } = await s.adminQueue();
    const note = items.find(
      i => i.type === 'note' && i.id === Number(ideaA.id)
    )!;
    assert.strictEqual(note.reports, 3);
    assert.deepStrictEqual(note.reasons, ['广告']);
    assert.strictEqual(note.author, '小A');
    assert.strictEqual(note.authorPhone, '138****0001');
    const crisis = items.find(i => i.type === 'reply' && i.why === 'crisis')!;
    assert.ok(crisis.content.includes('不想活'));
    assert.strictEqual(overview.pending, items.length);

    await s.adminReview({
      type: 'note',
      id: Number(ideaA.id),
      action: 'restore',
    });
    assert.ok(
      (await s.getAnnotations('k1', 'knowledge')).some(i => i.id === ideaA.id)
    );
    await s.adminReview({ type: 'reply', id: crisis.id, action: 'remove' });
    const after = await s.adminQueue();
    assert.strictEqual(after.items.length, 0);
    // 已处理过的举报不再计数：再来一个人举报只算 1
    await s.report('13800000006', 'note', Number(ideaA.id), '');
    assert.ok(
      (await s.getAnnotations('k1', 'knowledge')).some(i => i.id === ideaA.id)
    );

    const st = await s.adminStats(7);
    assert.strictEqual(st.series.length, 7);
    assert.ok(st.totals.ideas >= 2);
    assert.ok(st.totals.likes >= 1);
    assert.ok(st.people >= 3);
    assert.strictEqual(st.topArticles[0].articleKey, 'k1');
    assert.ok(st.notices.some(n => n.kind === 'idea_reply'));
    // 内部账号不算
    (s as any).internalUserIds = [A, B, C];
    const inner = await s.adminStats(7);
    assert.strictEqual(inner.totals.ideas, 0);
  });

  it('删想法：回复、赞、相关通知一起清掉', async () => {
    const s = service();
    await s.deleteAnnotation(Number(ideaA.id), A);
    const left = (await notices.list(A, {})).items.filter(
      i => i.link.includes(`note-${ideaA.id}`) && !i.title.includes('也划了')
    );
    assert.strictEqual(left.length, 0);
    const n = await q(
      'SELECT COUNT(*) n FROM annotation_reply WHERE annotation_id = ? AND status <> ?',
      [ideaA.id, 'removed']
    );
    assert.strictEqual(Number(n[0].n), 0);
  });
});
