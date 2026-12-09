import * as assert from 'assert';
import {
  QBANK_DAILY_FREE,
  decideAnswer,
  groupShuffle,
  isCorrect,
  matches,
  paperOf,
  publicQuestion,
  validPaper,
  countTree,
} from '../src/common/qbank';

const q = (id: string, extra: any = {}) => ({
  id, no: Number(id.slice(-3)), module: '判断推理', type: '逻辑判断', point: '加强削弱', difficulty: 2,
  stem: '题干', options: { A: '1', B: '2', C: '3', D: '4' }, answer: 'B', analysis: '……故正确答案为 B。',
  figs: [], material: null, ...extra,
});

describe('qbank 纯逻辑', () => {
  it('列表形状不带答案和解析', () => {
    const p: any = publicQuestion(q('csair-001'));
    assert.strictEqual(p.answer, undefined);
    assert.strictEqual(p.analysis, undefined);
    assert.strictEqual(p.multi, false);
    assert.strictEqual(publicQuestion(q('csair-002', { answer: 'AC' })).multi, true);
  });

  it('非会员每天 10 道新题，做过的题不占额度，会员不限', () => {
    assert.deepStrictEqual(decideAnswer(false, 0, false), { allowed: true, consumes: true, used: 1, quota: QBANK_DAILY_FREE });
    assert.strictEqual(decideAnswer(false, 9, false).allowed, true);
    assert.strictEqual(decideAnswer(false, 10, false).allowed, false);
    assert.strictEqual(decideAnswer(false, 10, true).allowed, true);
    assert.strictEqual(decideAnswer(false, 10, true).consumes, false);
    assert.strictEqual(decideAnswer(true, 500, false).allowed, true);
    assert.strictEqual(decideAnswer(true, 500, false).quota, null);
  });

  it('多选判题与顺序无关', () => {
    assert.ok(isCorrect({ answer: 'AC' }, 'CA'));
    assert.ok(!isCorrect({ answer: 'AC' }, 'A'));
    assert.ok(isCorrect({ answer: 'B' }, 'b'));
  });

  it('题号 → 卷子、筛选', () => {
    assert.strictEqual(paperOf('ln-tobacco-012'), 'ln-tobacco');
    assert.ok(matches(q('csair-001') as any, { paper: 'csair', point: '加强削弱' }));
    assert.ok(!matches(q('csair-001') as any, { module: '言语理解' }));
  });

  it('随机练习时资料组不拆开、组内保持顺序', () => {
    const qs: any[] = [q('a-001'), q('a-002', { material: 'm1' }), q('a-003', { material: 'm1' }), q('a-004', { material: 'm1' }), q('a-005')];
    for (const seed of [1, 7, 42, 999]) {
      const out = groupShuffle(qs, seed).map(x => x.id);
      const i = out.indexOf('a-002');
      assert.deepStrictEqual(out.slice(i, i + 3), ['a-002', 'a-003', 'a-004']);
      assert.strictEqual(out.length, 5);
    }
  });

  it('坏的发布文件整卷不用', () => {
    assert.ok(validPaper({ slug: 'csair', questions: [q('csair-001')] }));
    assert.ok(!validPaper({ slug: 'csair', questions: [q('csair-001', { answer: '' })] }));
    assert.ok(!validPaper({ slug: 'CSAIR!', questions: [] }));
    assert.deepStrictEqual(countTree([q('a-001'), q('a-002')] as any), { 判断推理: { 逻辑判断: { 加强削弱: 2 } } });
  });
});
