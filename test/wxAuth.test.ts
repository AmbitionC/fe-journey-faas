import * as assert from 'assert';
import {
  LIGHT_PREFIX,
  code2SessionUrl,
  isLightUserId,
  mergedExpiry,
  newLightUserId,
  parseSession,
} from '../src/common/wxAccount';
import { siteFromOrigin, WX_MP_ORIGIN } from '../src/common/signupSite';
import { WxAuthService, WX_BIND_SEND_DAILY } from '../src/service/auth/wx';

/**
 * 小程序微信登录与绑定手机号（2026-12-13）。
 *
 * 不碰真实微信和数据库：code2Session 经 fetchImpl 替身；数据库是一份内存里的小替身，
 * 只认本服务用到的那几条 SQL。重点验：同一个微信始终落到同一个账号、绑定后换成手机号账号、
 * 别人的登录态和已占用的手机号绑不了、会员时长并过去且不会两边都能用。
 */

const DAY = 86400000;

function fakeDb() {
  const wx: Array<{ openid: string; unionid: string; user_id: string; light_id: string; bound_at: any }> = [];
  const users: Record<string, { nickName: string; isMember: number; memberDate: string; role: string }> = {};
  const ents: Array<{ userId: string; source: string; startAt: Date; expireAt: Date; meta: string }> = [];
  const moved: string[] = [];
  const log: string[] = [];
  const failOn: RegExp[] = [];
  const q = async (sql: string, p: any[] = []): Promise<any> => {
    const s = sql.replace(/\s+/g, ' ').trim();
    log.push(s);
    if (failOn.some(r => r.test(s))) throw new Error('db down');
    if (s.startsWith('CREATE TABLE')) return [];
    if (s.startsWith('SELECT user_id, light_id FROM wx_account WHERE openid')) {
      return wx.filter(r => r.openid === p[0]).map(r => ({ user_id: r.user_id, light_id: r.light_id }));
    }
    if (s.startsWith('INSERT IGNORE INTO wx_account')) {
      if (!wx.some(r => r.openid === p[0])) wx.push({ openid: p[0], unionid: p[1], user_id: p[2], light_id: p[3], bound_at: null });
      return { affectedRows: 1 };
    }
    if (s.startsWith('SELECT 1 AS ok FROM wx_account WHERE light_id')) {
      return wx.some(r => r.light_id === p[0] && r.user_id === p[1]) ? [{ ok: 1 }] : [];
    }
    if (s.startsWith('SELECT 1 AS ok FROM wx_account WHERE user_id')) {
      return wx.some(r => r.user_id === p[0]) ? [{ ok: 1 }] : [];
    }
    if (s.startsWith('UPDATE wx_account SET user_id')) {
      const row = wx.find(r => r.light_id === p[1] && r.user_id === p[2]);
      if (!row) return { affectedRows: 0 };
      row.user_id = p[0];
      row.bound_at = new Date();
      return { affectedRows: 1 };
    }
    if (s.startsWith('SELECT nickName FROM `user`')) return users[p[0]] ? [{ nickName: users[p[0]].nickName }] : [];
    if (s.startsWith('SELECT isMember, memberDate FROM `user`')) {
      return users[p[0]] ? [{ isMember: users[p[0]].isMember, memberDate: users[p[0]].memberDate }] : [];
    }
    if (/^UPDATE (IGNORE )?(user_article_action|qbank_attempt|qbank_open|qbank_log) SET/.test(s)) {
      moved.push(`${/(user_article_action|qbank_\w+)/.exec(s)![1]}:${p[1]}>${p[0]}`);
      return { affectedRows: 2 };
    }
    if (s.startsWith('INSERT INTO member_entitlement')) {
      ents.push({ userId: p[0], source: p[1], startAt: p[2], expireAt: p[3], meta: p[4] });
      return { affectedRows: 1 };
    }
    if (s.startsWith('UPDATE member_entitlement SET expireAt')) {
      for (const e of ents) if (e.userId === p[1] && e.expireAt > p[2]) e.expireAt = p[0];
      return { affectedRows: 1 };
    }
    if (s.startsWith('UPDATE `user` SET isMember = 0')) {
      if (users[p[0]]) Object.assign(users[p[0]], { isMember: 0, memberDate: '1970-01-01 00:00:00' });
      return { affectedRows: 1 };
    }
    throw new Error('替身数据库不认识这条 SQL：' + s);
  };
  return { q, wx, users, ents, moved, log, failOn };
}

function fakeRedis(opts: { broken?: boolean } = {}) {
  const kv: Record<string, string> = {};
  const guard = () => {
    if (opts.broken) throw new Error('redis down');
  };
  return {
    kv,
    async incr(k: string) {
      guard();
      kv[k] = String(Number(kv[k] || 0) + 1);
      return Number(kv[k]);
    },
    async expire() {
      guard();
      return 1;
    },
    async del(...keys: string[]) {
      guard();
      for (const k of keys) delete kv[k];
      return keys.length;
    },
  };
}

/** 微信替身：code → openid 的对照表；不在表里的 code 回 40029。 */
function fakeWeixin(codes: Record<string, string>) {
  const urls: string[] = [];
  const fetchImpl = async (url: string) => {
    urls.push(url);
    const code = new URL(url).searchParams.get('js_code') || '';
    const body = codes[code] ? { openid: codes[code], session_key: 'never-stored' } : { errcode: 40029, errmsg: 'invalid code' };
    return { json: async () => body };
  };
  return { urls, fetchImpl };
}

function make(opts: { codes?: Record<string, string>; redis?: any; smsOk?: boolean; smsEnabled?: boolean } = {}) {
  const db = fakeDb();
  const redis = opts.redis || fakeRedis();
  const weixin = fakeWeixin(opts.codes || { c1: 'openid-A', c2: 'openid-A', c3: 'openid-B' });
  const tokens: Record<string, { userId: string; role: string }> = {};
  const sent: Array<{ phone: string; scene: string; ip: string }> = [];
  const verified: Array<{ phone: string; code: string; scene: string }> = [];
  let seq = 0;
  const svc: any = new WxAuthService();
  svc.userModel = { manager: { query: db.q } };
  svc.redisService = redis;
  svc.logger = { warn() {}, info() {} };
  svc.fetchImpl = weixin.fetchImpl;
  svc.authService = {
    async findByPhone(id: string) {
      return db.users[id] ? { id: '1', role: db.users[id].role } : null;
    },
    async issueToken(userId: string, role: string) {
      const token = `t${++seq}`;
      tokens[token] = { userId, role };
      return { token, expire: 604800 };
    },
  };
  svc.userService = {
    async createUser(dto: any) {
      if (db.users[dto.phoneNumber]) throw new Error('当前手机号已注册！');
      db.users[dto.phoneNumber] = { nickName: dto.nickName, isMember: 0, memberDate: '1970-01-01 00:00:00', role: 'user' };
      return { success: true };
    },
  };
  svc.smsAuthService = {
    enabled: () => opts.smsEnabled !== false,
    async send(phone: string, scene: string, ip: string) {
      sent.push({ phone, scene, ip });
    },
    async verify(phone: string, code: string, scene: string) {
      verified.push({ phone, code, scene });
      return opts.smsOk !== false && code === '123456';
    },
  };
  svc.entitlementService = {
    async currentExpiry(userId: string) {
      const now = new Date();
      const live = db.ents.filter(e => e.userId === userId && e.expireAt > now).map(e => e.expireAt.getTime());
      return live.length ? new Date(Math.max(...live)) : null;
    },
  };
  return { svc, db, redis, weixin, tokens, sent, verified };
}

async function rejection(p: Promise<any>): Promise<string | null> {
  try {
    await p;
    return null;
  } catch (e: any) {
    return e?.message || String(e);
  }
}

const PHONE = '13800000000';

describe('小程序微信登录与绑定手机号', () => {
  let saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    saved = { a: process.env.WX_MP_APPID, s: process.env.WX_MP_SECRET };
    process.env.WX_MP_APPID = 'wx-test-appid';
    process.env.WX_MP_SECRET = 'test-secret';
  });
  afterEach(() => {
    for (const [k, name] of [['a', 'WX_MP_APPID'], ['s', 'WX_MP_SECRET']]) {
      if (saved[k] === undefined) delete process.env[name];
      else process.env[name] = saved[k];
    }
  });

  describe('账号 ID 与小工具', () => {
    it('轻账号 ID 以 wx_ 开头、16 位，放得进最短的 userId 列（20 位）', () => {
      const ids = new Set<string>();
      for (let i = 0; i < 200; i++) {
        const id = newLightUserId();
        assert.ok(/^wx_[0-9a-z]{13}$/.test(id), id);
        ids.add(id);
      }
      assert.strictEqual(ids.size, 200);
      assert.ok(isLightUserId(LIGHT_PREFIX + 'abc'));
      assert.ok(!isLightUserId(PHONE));
      assert.ok(!isLightUserId(undefined));
    });

    it('code2Session 地址带齐四个参数；回包没有 openid 或带 errcode 都算失败', () => {
      const u = new URL(code2SessionUrl('appid', 'sec', 'the code'));
      assert.strictEqual(u.hostname, 'api.weixin.qq.com');
      assert.strictEqual(u.searchParams.get('js_code'), 'the code');
      assert.strictEqual(u.searchParams.get('grant_type'), 'authorization_code');
      assert.deepStrictEqual(parseSession({ openid: 'o1', session_key: 'k', unionid: 'u1' }), { openid: 'o1', unionid: 'u1' });
      assert.throws(() => parseSession({ errcode: 40029, errmsg: 'invalid code' }), /凭证已失效/);
      assert.throws(() => parseSession({}), /微信登录失败/);
    });

    it('会员时长接在手机号账号到期日之后；轻账号没剩余就不并', () => {
      const now = new Date('2026-12-13T00:00:00Z');
      const at = (d: number) => new Date(now.getTime() + d * DAY);
      assert.strictEqual(mergedExpiry(now, at(10), null), null);
      assert.strictEqual(mergedExpiry(now, null, at(-1)), null);
      assert.strictEqual(mergedExpiry(now, null, at(30))!.getTime(), at(30).getTime());
      assert.strictEqual(mergedExpiry(now, at(10), at(30))!.getTime(), at(40).getTime());
      // 手机号账号的会员已经过期：从现在起算，不从过期那天起算
      assert.strictEqual(mergedExpiry(now, at(-5), at(30))!.getTime(), at(30).getTime());
    });

    it('小程序注册来源记成 mp', () => {
      assert.strictEqual(siteFromOrigin(WX_MP_ORIGIN), 'mp');
    });
  });

  describe('登录', () => {
    it('没配 AppID 和密钥时报「暂未开通」，不去请求微信', async () => {
      delete process.env.WX_MP_SECRET;
      const { svc, weixin } = make();
      assert.ok(!svc.enabled());
      assert.match((await rejection(svc.login('c1')))!, /暂未开通/);
      assert.strictEqual(weixin.urls.length, 0);
    });

    it('第一次登录建轻账号，同一个微信再登录还是同一个账号', async () => {
      const { svc, db, tokens } = make();
      const a = await svc.login('c1');
      assert.ok(a.isNew && !a.phoneBound);
      assert.ok(isLightUserId(a.userId));
      assert.ok(db.users[a.userId], '轻账号在 user 表里要有一行');
      assert.strictEqual(tokens[a.token].userId, a.userId);
      const b = await svc.login('c2');
      assert.ok(!b.isNew);
      assert.strictEqual(b.userId, a.userId);
      assert.strictEqual(db.wx.length, 1);
      const other = await svc.login('c3');
      assert.notStrictEqual(other.userId, a.userId);
    });

    it('code 无效时给出可以重试的提示，不建账号', async () => {
      const { svc, db } = make();
      assert.match((await rejection(svc.login('bad')))!, /凭证已失效/);
      assert.match((await rejection(svc.login('')))!, /凭证无效/);
      assert.strictEqual(db.wx.length, 0);
    });

    it('上次建号建到一半（有映射、没有 user 行）时，这次登录补上', async () => {
      const { svc, db } = make();
      db.wx.push({ openid: 'openid-A', unionid: '', user_id: 'wx_half0000000000'.slice(0, 16), light_id: 'wx_half0000000000'.slice(0, 16), bound_at: null });
      const r = await svc.login('c1');
      assert.ok(!r.isNew);
      assert.ok(db.users[r.userId]);
    });
  });

  describe('绑定手机号', () => {
    it('发码：只给还没绑定的微信轻账号发，用途记为 bind，每个账号每天有上限', async () => {
      const { svc, sent } = make();
      const a = await svc.login('c1');
      assert.match((await rejection(svc.sendBindCode('', PHONE, '1.1.1.1')))!, /请先在小程序里登录/);
      assert.match((await rejection(svc.sendBindCode(PHONE, PHONE, '1.1.1.1')))!, /已经绑定过/);
      assert.match((await rejection(svc.sendBindCode('wx_notexist00000', PHONE, '1.1.1.1')))!, /已经绑定过/);
      for (let i = 0; i < WX_BIND_SEND_DAILY; i++) await svc.sendBindCode(a.userId, PHONE, '1.1.1.1');
      assert.strictEqual(sent.length, WX_BIND_SEND_DAILY);
      assert.deepStrictEqual(sent[0], { phone: PHONE, scene: 'bind', ip: '1.1.1.1' });
      assert.match((await rejection(svc.sendBindCode(a.userId, PHONE, '1.1.1.1')))!, /次数已达上限/);
      assert.strictEqual(sent.length, WX_BIND_SEND_DAILY);
    });

    it('发码：计数用的 Redis 挂了就拒发', async () => {
      const ok = make();
      const a = await ok.svc.login('c1');
      ok.svc.redisService = fakeRedis({ broken: true });
      assert.match((await rejection(ok.svc.sendBindCode(a.userId, PHONE, '1.1.1.1')))!, /暂不可用/);
      assert.strictEqual(ok.sent.length, 0);
    });

    it('验证码不对不绑定', async () => {
      const { svc, db } = make();
      const a = await svc.login('c1');
      assert.match((await rejection(svc.bindPhone(a.userId, PHONE, '000000')))!, /验证码错误或已过期/);
      assert.strictEqual(db.wx[0].user_id, a.userId);
    });

    it('手机号没注册过：用它建号、沿用昵称，之后这个微信登录拿到的就是手机号账号', async () => {
      const { svc, db, tokens, verified, redis } = make();
      const a = await svc.login('c1');
      redis.kv[`token:${a.token}`] = 'x';
      const nick = db.users[a.userId].nickName;
      const r = await svc.bindPhone(a.userId, PHONE, '123456', a.token);
      assert.ok(r.phoneBound && r.isNew);
      assert.strictEqual(verified[0].scene, 'bind');
      assert.strictEqual(db.users[PHONE].nickName, nick);
      assert.strictEqual(tokens[r.token].userId, PHONE);
      assert.ok(!(`token:${a.token}` in redis.kv), '旧的轻账号登录态要作废');
      assert.deepStrictEqual(db.moved.sort(), [
        `qbank_attempt:${a.userId}>${PHONE}`,
        `qbank_log:${a.userId}>${PHONE}`,
        `qbank_open:${a.userId}>${PHONE}`,
        `user_article_action:${a.userId}>${PHONE}`,
      ]);
      const again = await svc.login('c2');
      assert.ok(again.phoneBound && !again.isNew);
      assert.strictEqual(again.userId, PHONE);
      // 已经绑定：轻账号的旧登录态不能再绑一次
      assert.match((await rejection(svc.bindPhone(a.userId, '13900000000', '123456')))!, /已经绑定过/);
    });

    it('手机号是网页版老账号：不重复建号，角色跟着老账号', async () => {
      const { svc, db, tokens } = make();
      db.users[PHONE] = { nickName: '老用户', isMember: 0, memberDate: '1970-01-01 00:00:00', role: 'admin' };
      const a = await svc.login('c1');
      const r = await svc.bindPhone(a.userId, PHONE, '123456');
      assert.ok(!r.isNew);
      assert.strictEqual(db.users[PHONE].nickName, '老用户');
      assert.strictEqual(tokens[r.token].role, 'admin');
    });

    it('一个手机号只能绑一个微信', async () => {
      const { svc } = make();
      const a = await svc.login('c1');
      const b = await svc.login('c3');
      await svc.bindPhone(a.userId, PHONE, '123456');
      assert.match((await rejection(svc.sendBindCode(b.userId, PHONE, '1.1.1.1')))!, /已经绑定了另一个微信/);
      assert.match((await rejection(svc.bindPhone(b.userId, PHONE, '123456')))!, /已经绑定了另一个微信/);
    });

    it('轻账号买的会员并到手机号账号：接在原到期日后，轻账号那份同时作废', async () => {
      const { svc, db } = make();
      const a = await svc.login('c1');
      const now = Date.now();
      db.users[PHONE] = { nickName: '老用户', isMember: 0, memberDate: '1970-01-01 00:00:00', role: 'user' };
      db.ents.push({ userId: PHONE, source: 'purchase', startAt: new Date(now), expireAt: new Date(now + 10 * DAY), meta: '' });
      db.ents.push({ userId: a.userId, source: 'purchase', startAt: new Date(now), expireAt: new Date(now + 30 * DAY), meta: '' });
      const r = await svc.bindPhone(a.userId, PHONE, '123456');
      assert.strictEqual(r.merged['会员天数'], 30);
      const merged = db.ents.find(e => e.source === 'wx_merge')!;
      assert.strictEqual(merged.userId, PHONE);
      const days = (merged.expireAt.getTime() - now) / DAY;
      assert.ok(Math.abs(days - 40) < 0.01, `应该是 40 天后到期，实际 ${days}`);
      assert.ok(db.ents.filter(e => e.userId === a.userId).every(e => e.expireAt.getTime() <= Date.now()), '轻账号的权益要置为到期');
    });

    it('某张表并失败不让绑定失败（映射已改，数据留在轻账号名下待补）', async () => {
      const { svc, db } = make();
      const a = await svc.login('c1');
      db.failOn.push(/qbank_attempt/);
      const r = await svc.bindPhone(a.userId, PHONE, '123456');
      assert.ok(r.phoneBound);
      assert.ok(!('做题记录' in r.merged));
      assert.strictEqual(r.merged['收藏和点赞'], 2);
      assert.strictEqual(db.wx[0].user_id, PHONE);
    });
  });
});
