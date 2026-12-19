import * as assert from 'assert';
import { summarizeTrialUsage } from '../src/service/growth';

/**
 * 试用用量汇总走的是免登录导出（只认 x-sync-secret），
 * 所以除了数字要对，还要钉住：输出里不出现任何用户标识。
 */
describe('summarizeTrialUsage', () => {
  const rows = [
    { userId: '17394940726', event: 'project_trial_run', day: '2026-11-29', props: { project: 'eval-evolve', scenario: 'evolve-prompt', inputTokens: 700, outputTokens: 100, seconds: 170, stopped: 'done' } },
    { userId: '17394940726', event: 'project_trial_run', day: '2026-11-29', props: { project: 'eval-evolve', scenario: 'evolve-config', inputTokens: 400, outputTokens: 0, seconds: 90, stopped: 'done' } },
    { userId: '13800138000', event: 'project_trial_run', day: '2026-11-30', props: JSON.stringify({ project: 'general-agent', scenario: 'store', inputTokens: 150, outputTokens: 50, seconds: 40, stopped: 'timeout' }) },
    { userId: '17394940726', event: 'project_trial_denied', day: '2026-11-29', props: { project: 'eval-evolve', scenario: 'evolve-prompt', reason: 'quota' } },
    { userId: '15900000000', event: 'project_trial_denied', day: '2026-11-30', props: { project: 'ecom-growth', scenario: 'campaign', reason: 'member' } },
    { userId: '15900000000', event: 'page_view', props: {} },
  ];

  it('按项目、场景、拒绝原因汇总', () => {
    const s = summarizeTrialUsage(rows);
    assert.strictEqual(s.runs, 3);
    assert.strictEqual(s.tokens, 1400);
    assert.strictEqual(s.users, 2);
    assert.deepStrictEqual(
      s.byProject.map((p) => [p.project, p.runs, p.tokens, p.users, p.avgTokens, p.avgSeconds]),
      [['eval-evolve', 2, 1200, 1, 600, 130], ['general-agent', 1, 200, 1, 200, 40]],
    );
    assert.deepStrictEqual(s.byProject[1].stopped, { timeout: 1 });
    assert.strictEqual(s.byScenario[0].scenario, 'eval-evolve:evolve-prompt');
    assert.deepStrictEqual(s.denied, { 'eval-evolve:quota': 1, 'ecom-growth:member': 1 });
    assert.strictEqual(s.peakDayTokens, 1200);
  });

  it('按人只出名次和占比', () => {
    const s = summarizeTrialUsage(rows);
    assert.deepStrictEqual(s.topUsers[0], { rank: 1, runs: 2, tokens: 1200, share: 85.7, denied: 1 });
    assert.strictEqual(s.topUsers.length, 3);
  });

  it('输出里不出现任何用户标识', () => {
    const text = JSON.stringify(summarizeTrialUsage(rows));
    for (const id of ['17394940726', '13800138000', '15900000000']) {
      assert.ok(!text.includes(id), `泄露了 ${id}`);
    }
  });

  it('空输入和坏数据不抛错', () => {
    assert.strictEqual(summarizeTrialUsage([]).runs, 0);
    const s = summarizeTrialUsage([{ userId: null, event: 'project_trial_run', props: '{坏的' }]);
    assert.strictEqual(s.runs, 1);
    assert.strictEqual(s.tokens, 0);
  });
});
