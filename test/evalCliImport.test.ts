import { strict as assert } from 'assert';
import { spawnSync } from 'child_process';
import { resolve } from 'path';

describe('offline evaluation CLI entry point', function () {
  this.timeout(15000);
  const entry = resolve(__dirname, '../src/eval/cli.ts');
  const register = require.resolve('ts-node/register/transpile-only');
  const run = (args: string[]) =>
    spawnSync(process.execPath, ['--no-experimental-strip-types', '-r', register, ...args], {
      cwd: resolve(__dirname, '..'),
      env: { PATH: process.env.PATH || '', NODE_ENV: 'unittest' },
      encoding: 'utf8',
      timeout: 10000,
    });

  it('does not execute main or exit when Midway imports the module', () => {
    const result = run(['-e', 'require(process.argv[1]); console.log("imported");', entry]);
    assert.equal(result.status, 0);
    assert.equal(result.stdout.trim(), 'imported');
    assert.equal(result.stderr.trim(), '');
  });

  it('still rejects direct CLI invocation without a model key', () => {
    const result = run([entry]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /缺少 LLM_API_KEY/);
    assert.equal(result.stdout.trim(), '');
  });
});
