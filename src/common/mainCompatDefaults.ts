// Called exclusively by the main Web server.js entry, before any service imports.
// Keep all explicit overrides, including empty strings. A conflicting injected
// function name must never apply this default to another function.
export function applyMainCompatDefaults(env: NodeJS.ProcessEnv) {
  const names = [env.FC_FUNCTION_NAME, env.FC_FUNC_NAME].filter(Boolean);
  if (env.NODE_ENV !== 'production' || names.some(n => n !== 'fe-journey-main')) return;
  if (!Object.prototype.hasOwnProperty.call(env, 'GITHUB_API_BASE'))
    env.GITHUB_API_BASE = 'https://api.github.com/repos/AmbitionC/front-end-journey-resource';
}
