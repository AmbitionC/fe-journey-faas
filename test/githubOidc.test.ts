import * as assert from 'assert';
import * as crypto from 'crypto';
import { verifyGithubOidc, GITHUB_OIDC_ISSUER, Jwk } from '../src/common/githubOidc';

const b64 = (v: any) => Buffer.from(JSON.stringify(v)).toString('base64url');
const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk: Jwk = { ...(pair.publicKey.export({ format: 'jwk' }) as any), kid: 'k1' };
const NOW = 1_800_000_000;
const AUD = 'agent-journey-usage-report';
const REPO = 'AmbitionC/agent-journey-projects';

const sign = (claims: any, header: any = { alg: 'RS256', kid: 'k1', typ: 'JWT' }, key = pair.privateKey) => {
  const head = `${b64(header)}.${b64(claims)}`;
  const sig = crypto.sign('RSA-SHA256', Buffer.from(head), key).toString('base64url');
  return `${head}.${sig}`;
};
const good = (over: any = {}) => ({
  iss: GITHUB_OIDC_ISSUER,
  aud: AUD,
  exp: NOW + 300,
  nbf: NOW - 10,
  repository: REPO,
  ...over,
});
const opts = {
  audience: AUD,
  repositories: ['ambitionc/agent-journey-projects'],
  loadKeys: async () => [jwk],
  now: () => NOW,
};

describe('GitHub Actions 身份令牌校验', () => {
  it('签名、签发方、受众、仓库都对：通过（仓库名不分大小写）', async () => {
    const claims = await verifyGithubOidc(sign(good()), opts);
    assert.strictEqual(claims.repository, REPO);
  });

  it('别的仓库签出来的令牌：拒绝', async () => {
    await assert.rejects(verifyGithubOidc(sign(good({ repository: 'someone/fork' })), opts), /允许名单/);
    await assert.rejects(verifyGithubOidc(sign(good({ repository: undefined })), opts), /允许名单/);
  });

  it('受众不对：拒绝（给别的服务签的令牌不能拿来用）', async () => {
    await assert.rejects(verifyGithubOidc(sign(good({ aud: 'https://github.com/AmbitionC' })), opts), /受众/);
  });

  it('签发方不对、已过期、还没生效：拒绝', async () => {
    await assert.rejects(verifyGithubOidc(sign(good({ iss: 'https://evil.example' })), opts), /签发方/);
    await assert.rejects(verifyGithubOidc(sign(good({ exp: NOW - 600 })), opts), /过期/);
    await assert.rejects(verifyGithubOidc(sign(good({ exp: undefined })), opts), /过期/);
    await assert.rejects(verifyGithubOidc(sign(good({ nbf: NOW + 600 })), opts), /没生效/);
  });

  it('用别的私钥签、或改过内容：拒绝', async () => {
    await assert.rejects(verifyGithubOidc(sign(good(), undefined, other.privateKey), opts), /签名/);
    const [h, , s] = sign(good()).split('.');
    await assert.rejects(verifyGithubOidc(`${h}.${b64(good({ repository: REPO, exp: NOW + 9999 }))}.${s}`, opts), /签名/);
  });

  it('不接受 none 和对称算法（防止拿公钥当密钥伪造）', async () => {
    const claims = good();
    const none = `${b64({ alg: 'none', kid: 'k1' })}.${b64(claims)}.`;
    await assert.rejects(verifyGithubOidc(none, opts), /格式|算法/);
    const head = `${b64({ alg: 'HS256', kid: 'k1' })}.${b64(claims)}`;
    const pem = pair.publicKey.export({ type: 'spki', format: 'pem' });
    const mac = crypto.createHmac('sha256', pem).update(head).digest('base64url');
    await assert.rejects(verifyGithubOidc(`${head}.${mac}`, opts), /算法/);
  });

  it('找不到对应公钥、格式乱七八糟：拒绝', async () => {
    await assert.rejects(verifyGithubOidc(sign(good(), { alg: 'RS256', kid: 'nope' }), opts), /公钥/);
    for (const bad of ['', 'abc', 'a.b', 'a.b.c', '..']) {
      await assert.rejects(verifyGithubOidc(bad, opts));
    }
  });

  it('取公钥失败：拒绝，不放行', async () => {
    await assert.rejects(
      verifyGithubOidc(sign(good()), { ...opts, loadKeys: async () => { throw new Error('网络不通'); } }),
      /网络不通/
    );
  });
});
