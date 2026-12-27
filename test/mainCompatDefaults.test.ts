import { strict as assert } from 'assert';
const { applyMainCompatDefaults } = require('../main-compat-defaults.cjs');
describe('main FC compatible defaults', () => {
  it('uses the live public resource repository only when unset in the main production entry', () => {
    const env = { NODE_ENV: 'production', FC_FUNCTION_NAME: 'fe-journey-main' } as any;
    applyMainCompatDefaults(env);
    assert.equal(env.GITHUB_API_BASE, 'https://api.github.com/repos/AmbitionC/front-end-journey-resource');
    assert.deepEqual(Object.keys(env).sort(), ['FC_FUNCTION_NAME','GITHUB_API_BASE','NODE_ENV']);
  });
  it('preserves explicit values including empty and leaves all other functions/local modes untouched', () => {
    for (const env of [
      { NODE_ENV: 'production', FC_FUNCTION_NAME: 'fe-journey-main', GITHUB_API_BASE: '' },
      { NODE_ENV: 'production', FC_FUNC_NAME: 'fe-journey-main', GITHUB_API_BASE: 'https://example.invalid' },
      { NODE_ENV: 'production', FC_FUNCTION_NAME: 'other' },
      { NODE_ENV: 'local', FC_FUNCTION_NAME: 'fe-journey-main' },
      { NODE_ENV: 'production' },
    ]) {
      const expected = { ...env };
      applyMainCompatDefaults(env);
      assert.deepEqual(env, expected);
    }
  });
});
