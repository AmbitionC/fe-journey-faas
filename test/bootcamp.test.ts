import * as assert from 'assert';
import {
  CONSULT,
  CONSULT_OPTIONS,
  cleanConsult,
  COHORT,
  cleanIntent,
  cleanWechat,
  daysLeft,
  intentClosed,
  publicCount,
  SHOW_COUNT_MIN,
} from '../src/service/bootcamp/rules';
import { BootcampStore } from '../src/service/bootcamp/store';

const good = {
  wechat: 'aj_tester01',
  stage: 'grad2027',
  direction: 'agent',
  level: 'basics',
  needs: ['project', 'mock', 'project', 'bogus'],
  hours: 'h10_20',
  budget: 'b199_499',
  note: '  想做一个  RAG 项目  ',
};

describe('冲刺营意向：规则', () => {
  it('表单规整：多选去重去非法、留言压空白', () => {
    const r = cleanIntent(good);
    assert.ok(r.ok);
    if (!r.ok) return;
    assert.deepStrictEqual(r.value.needs, ['project', 'mock']);
    assert.strictEqual(r.value.note, '想做一个 RAG 项目');
    assert.strictEqual(r.value.plan, 'standard');
    assert.strictEqual(r.value.school, null);
  });

  it('保障版要审核：学校、学历、至少 20 字项目经历必填；简历链接只收 http(s)', () => {
    const g = { ...good, plan: 'guarantee' };
    assert.ok(!cleanIntent(g).ok);
    assert.ok(!cleanIntent({ ...g, school: '某某大学', degree: 'master' }).ok);
    const full = {
      ...g,
      school: '某某大学',
      degree: 'master',
      projectBrief: '做过一个基于 RAG 的课程问答助手，负责检索和评测两部分',
    };
    const r = cleanIntent(full);
    assert.ok(r.ok && r.value.plan === 'guarantee' && r.value.degree === 'master');
    assert.ok(!cleanIntent({ ...full, resumeLink: 'javascript:alert(1)' }).ok);
    assert.ok(cleanIntent({ ...full, resumeLink: 'https://pan.example.com/s/1' }).ok);
  });

  it('必填项缺了给中文提示，选填项非法就当没填', () => {
    assert.ok(!cleanIntent({ ...good, stage: 'x' }).ok);
    assert.ok(!cleanIntent({ ...good, needs: [] }).ok);
    const r = cleanIntent({ ...good, budget: 'free', wechat: '' });
    assert.ok(r.ok && r.value.budget === null && r.value.wechat === null);
  });

  it('微信号：字母开头 6–20 位或手机号', () => {
    assert.strictEqual(cleanWechat('wxid_abc'), 'wxid_abc');
    assert.strictEqual(cleanWechat('13800000000'), '13800000000');
    assert.strictEqual(cleanWechat('1abc'), 'invalid');
    assert.strictEqual(cleanWechat('<script>'), 'invalid');
  });

  it('截止日当天还能登记，次日关闭（按北京时间）', () => {
    // 截止日北京时间 23:30 = UTC 15:30
    const lastEvening = new Date(`${COHORT.intentDeadline}T15:30:00Z`);
    assert.strictEqual(intentClosed(COHORT, lastEvening), false);
    assert.strictEqual(daysLeft(COHORT, lastEvening), 1);
    const nextMorning = new Date(`${COHORT.intentDeadline}T16:30:00Z`);
    assert.strictEqual(intentClosed(COHORT, nextMorning), true);
    assert.strictEqual(daysLeft(COHORT, nextMorning), 0);
  });

  it('一对一咨询报名：阶段和想要的帮助必填，方向/准备程度留空', () => {
    assert.strictEqual((cleanConsult({ needs: ['mock'] }) as any).error, '请选一下你现在的阶段');
    assert.strictEqual((cleanConsult({ stage: 'grad2027', needs: ['project_x'] }) as any).error, '想要的帮助至少选一项');
    const r = cleanConsult({ stage: 'grad2027', needs: ['mock', 'mock', 'career'], budget: 'b99_199', note: '  想练  二面 ' }) as any;
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(r.value.needs, ['mock', 'career']);
    assert.strictEqual(r.value.budget, 'b99_199');
    assert.strictEqual(r.value.note, '想练 二面');
    assert.strictEqual(r.value.direction, '');
    // 冲刺营的价位档不认
    assert.strictEqual((cleanConsult({ stage: 'working', needs: ['resume'], budget: 'gt1000' }) as any).value.budget, null);
  });

  it('人数不到门槛不对外展示', () => {
    assert.strictEqual(publicCount(SHOW_COUNT_MIN - 1), null);
    assert.strictEqual(publicCount(SHOW_COUNT_MIN), SHOW_COUNT_MIN);
  });

  it('第一期不许出现往期、offer 人数之类的数字字段', () => {
    const keys = Object.keys(COHORT).join(',');
    assert.ok(!/past|alumni|offer|review/i.test(keys));
  });
});

/** 对着真 MySQL：登记、修改、撤回、重报、人数排除内部账号、看板。本地没有库时整组跳过。 */
describe('冲刺营意向（真 MySQL）', function () {
  this.timeout(60000);
  let conn: any;
  const dbName = `bootcamp_test_${Date.now()}`;
  let store: BootcampStore;
  const A = '13800000001';
  const B = '13800000002';
  const OWNER = '13800000009';
  const C = 'test-cohort';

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
    store = new BootcampStore(async (sql, params) => {
      const [rows] = await conn.query(sql, params);
      return rows;
    });
  });

  after(async () => {
    if (conn) {
      await conn.query(`DROP DATABASE IF EXISTS \`${dbName}\``).catch(() => {});
      await conn.end().catch(() => {});
    }
  });

  it('一人一条：再提交是修改，撤回后再报回到新登记', async () => {
    const v = (cleanIntent(good) as any).value;
    assert.deepStrictEqual(await store.upsert(C, A, v, 'nav'), { created: true });
    assert.deepStrictEqual(
      await store.upsert(C, A, { ...v, level: 'project' }, 'nav'),
      { created: false }
    );
    let mine = await store.mine(C, A);
    assert.strictEqual(mine?.level, 'project');
    assert.deepStrictEqual(mine?.needs, ['project', 'mock']);

    await store.setStatus((await store.list(C))[0].id, 'contacted', '已加微信');
    assert.strictEqual((await store.mine(C, A))?.status, 'contacted');

    assert.strictEqual(await store.withdraw(C, A), true);
    assert.strictEqual(await store.mine(C, A), null);
    assert.strictEqual(await store.activeCount(C), 0);

    await store.upsert(C, A, v, null);
    mine = await store.mine(C, A);
    assert.strictEqual(mine?.status, 'new');
  });

  it('人数和看板排除内部账号，撤回的不算有效', async () => {
    const v = (cleanIntent(good) as any).value;
    await store.upsert(C, B, { ...v, stage: 'working', needs: ['resume'] }, null);
    await store.upsert(C, OWNER, v, null);
    assert.strictEqual(await store.activeCount(C, [OWNER]), 2);
    await store.withdraw(C, B);
    const s = await store.stats(C, [OWNER]);
    assert.strictEqual(s.total, 2);
    assert.strictEqual(s.active, 1);
    assert.strictEqual(s.withdrawn, 1);
    assert.strictEqual(s.stage.grad2027, 1);
    assert.strictEqual(s.stage.working, 0);
    assert.strictEqual(s.needs.project, 1);
    assert.strictEqual(s.plan.standard, 1);
    assert.deepStrictEqual(await store.countsByPlan(C, [OWNER]), {
      standard: 1,
      guarantee: 0,
    });
    assert.ok(Array.isArray(s.funnel));
    const list = await store.list(C, [OWNER]);
    assert.strictEqual(list.find(r => r.userId === OWNER)?.internal, true);
  });

  it('一对一咨询报名和冲刺营分开记，同一个人两边各一条', async () => {
    const v = (cleanConsult({ stage: 'grad2027', needs: ['mock'], budget: 'lt99' }) as any).value;
    assert.deepStrictEqual(await store.upsert(CONSULT.slug, A, v, 'services'), { created: true });
    assert.strictEqual(await store.activeCount(CONSULT.slug), 1);
    assert.ok(await store.mine(C, A));
    const s = await store.stats(CONSULT.slug, [], CONSULT_OPTIONS);
    assert.strictEqual(s.needs.mock, 1);
    assert.strictEqual(s.budget.lt99, 1);
    assert.strictEqual(s.needs.project, 0);
  });
});
