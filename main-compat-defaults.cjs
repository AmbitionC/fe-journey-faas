// This entry belongs only to the existing FC Web server; avoid altering the
// common Midway defaults for local development, other functions, or explicit overrides.
function applyMainCompatDefaults(env) {
  const names = [env.FC_FUNCTION_NAME, env.FC_FUNC_NAME].filter(Boolean);
  if (env.NODE_ENV !== 'production' || names.length === 0 ||
      names.some(n => n !== 'fe-journey-main')) return;
  if (!Object.prototype.hasOwnProperty.call(env, 'GITHUB_API_BASE'))
    env.GITHUB_API_BASE = 'https://api.github.com/repos/AmbitionC/front-end-journey-resource';
}
module.exports = { applyMainCompatDefaults };
