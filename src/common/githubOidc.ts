import * as crypto from 'crypto';
import fetch from 'node-fetch';

/**
 * 校验 GitHub Actions 的身份令牌（OIDC）。
 *
 * 用途：私有仓库里的定时任务要拉只读的聚合数据，以前靠在两个仓库各存一份共享密钥。
 * GitHub 会给每次工作流运行签发一个短期令牌，里面写明是哪个仓库、哪个工作流在跑，
 * 这里验签并核对仓库名，就不需要再复制密钥了。
 *
 * 只认：RS256、指定的签发方、指定的受众、未过期、仓库在白名单里。任何一项不满足都拒绝。
 */
export const GITHUB_OIDC_ISSUER = 'https://token.actions.githubusercontent.com';
const JWKS_URL = `${GITHUB_OIDC_ISSUER}/.well-known/jwks`;
const JWKS_TTL_MS = 60 * 60 * 1000;
const CLOCK_SKEW_SEC = 60;

export interface Jwk {
  kid: string;
  kty: string;
  n: string;
  e: string;
  alg?: string;
}

export interface GithubOidcClaims {
  iss: string;
  aud: string | string[];
  exp: number;
  nbf?: number;
  repository: string;
  repository_owner?: string;
  workflow?: string;
  ref?: string;
}

export interface VerifyOptions {
  /** 期望的受众：请求方申请令牌时填的 audience，防止别处签发的令牌被拿来重放 */
  audience: string;
  /** 允许的仓库（owner/name），比较时不分大小写 */
  repositories: string[];
  /** 取公钥的函数，测试时替换；默认去 GitHub 拉并缓存一小时 */
  loadKeys?: () => Promise<Jwk[]>;
  /** 当前时间（秒），测试时替换 */
  now?: () => number;
}

let cache: { at: number; keys: Jwk[] } | null = null;

export async function fetchGithubJwks(): Promise<Jwk[]> {
  if (cache && Date.now() - cache.at < JWKS_TTL_MS) return cache.keys;
  const res = await fetch(JWKS_URL, { timeout: 8000 } as any);
  if (!res.ok) throw new Error(`取 GitHub 公钥失败：HTTP ${res.status}`);
  const body = (await res.json()) as { keys?: Jwk[] };
  const keys = Array.isArray(body.keys) ? body.keys : [];
  if (!keys.length) throw new Error('GitHub 公钥列表为空');
  cache = { at: Date.now(), keys };
  return keys;
}

const decodePart = (part: string): any =>
  JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

/** 校验通过返回令牌里的声明；不通过抛错，错误信息不含令牌内容 */
export async function verifyGithubOidc(
  token: string,
  options: VerifyOptions
): Promise<GithubOidcClaims> {
  const parts = String(token || '').split('.');
  if (parts.length !== 3 || parts.some((p) => !p)) throw new Error('令牌格式不对');
  let header: any;
  let claims: GithubOidcClaims;
  try {
    header = decodePart(parts[0]);
    claims = decodePart(parts[1]);
  } catch {
    throw new Error('令牌格式不对');
  }
  // 算法写死：不接受 none，也不接受对称算法（否则可以拿公钥当密钥伪造）
  if (header?.alg !== 'RS256' || typeof header?.kid !== 'string') {
    throw new Error('令牌算法不被接受');
  }
  const keys = await (options.loadKeys ?? fetchGithubJwks)();
  const jwk = keys.find((k) => k.kid === header.kid && k.kty === 'RSA');
  if (!jwk) throw new Error('找不到对应的公钥');
  const publicKey = crypto.createPublicKey({ key: jwk as any, format: 'jwk' });
  const ok = crypto.verify(
    'RSA-SHA256',
    Buffer.from(`${parts[0]}.${parts[1]}`),
    publicKey,
    Buffer.from(parts[2], 'base64url')
  );
  if (!ok) throw new Error('令牌签名不对');

  const now = (options.now ?? (() => Math.floor(Date.now() / 1000)))();
  if (claims.iss !== GITHUB_OIDC_ISSUER) throw new Error('令牌签发方不对');
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!options.audience || !aud.includes(options.audience)) throw new Error('令牌受众不对');
  if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW_SEC < now) {
    throw new Error('令牌已过期');
  }
  if (typeof claims.nbf === 'number' && claims.nbf - CLOCK_SKEW_SEC > now) {
    throw new Error('令牌还没生效');
  }
  const repo = String(claims.repository || '').toLowerCase();
  const allowed = options.repositories.map((r) => r.toLowerCase());
  if (!repo || !allowed.includes(repo)) throw new Error('这个仓库不在允许名单里');
  return claims;
}
