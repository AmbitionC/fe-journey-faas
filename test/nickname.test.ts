import * as assert from 'assert';
import {
  NICK_ADJECTIVES,
  NICK_NOUNS,
  NICKNAME_SPACE,
  displayNickName,
  isGeneratedNickName,
  isLegacyAutoNickName,
  isSystemNickName,
  nicknameFromSeed,
  normalizeNickName,
  randomNickName,
} from '../src/common/nickname';
import { publicNickName } from '../src/common/leaderboard';

// 词库里不该出现的字（冒犯、低俗、政治、自嘲过头）；任何组合拼出来也不能含这些
const BANNED = ['死', '傻', '蠢', '丑', '穷', '废', '杀', '毒', '屌', '屎', '党', '国', '菜鸡', '韭菜', '社畜', '打工', '屌丝', '失业', '裁员', '躺平', '摆烂'];

describe('默认昵称词库', () => {
  it('两段词库无重复，组合空间 ≥ 2000', () => {
    assert.strictEqual(new Set(NICK_ADJECTIVES).size, NICK_ADJECTIVES.length);
    assert.strictEqual(new Set(NICK_NOUNS).size, NICK_NOUNS.length);
    assert.strictEqual(NICKNAME_SPACE, NICK_ADJECTIVES.length * NICK_NOUNS.length);
    assert.ok(NICKNAME_SPACE >= 2000, String(NICKNAME_SPACE));
  });

  it('全部组合：长度 ≤ 10、无敏感字、能被识别为系统名', () => {
    for (const a of NICK_ADJECTIVES)
      for (const n of NICK_NOUNS) {
        const nick = a + n;
        assert.ok(Array.from(nick).length <= 10, nick);
        for (const b of BANNED) assert.ok(!nick.includes(b), `${nick} 含 ${b}`);
        assert.ok(isGeneratedNickName(nick), nick);
      }
  });

  it('随机生成落在词库里，且有足够的随机性', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 300; i++) {
      const n = randomNickName();
      assert.ok(isGeneratedNickName(n), n);
      seen.add(n);
    }
    assert.ok(seen.size > 200, `300 次只出了 ${seen.size} 种`);
  });

  it('种子生成是确定性的', () => {
    assert.strictEqual(nicknameFromSeed('u42'), nicknameFromSeed('u42'));
    assert.ok(isGeneratedNickName(nicknameFromSeed('u42')));
    const many = new Set(Array.from({ length: 200 }, (_, i) => nicknameFromSeed(`u${i}`)));
    assert.ok(many.size > 150);
  });

  it('识别旧默认昵称，自定义昵称不误判', () => {
    assert.ok(isLegacyAutoNickName('用户_090203'));
    assert.ok(isLegacyAutoNickName(' 用户_235959 '));
    for (const n of ['用户_12345', '用户090203', '小陈的小木屋', '用户_0902031', '', null])
      assert.ok(!isLegacyAutoNickName(n as any), String(n));
    assert.ok(!isGeneratedNickName('元气'));
    assert.ok(!isGeneratedNickName('元气调参侠2'));
    assert.ok(!isGeneratedNickName('小陈的小木屋'));
    assert.ok(isSystemNickName('用户_090203'));
    assert.ok(isSystemNickName('元气调参侠'));
  });

  it('展示：旧默认昵称按 id 换成词库名，其他原样', () => {
    const legacy = { id: '7', nickName: '用户_090203' };
    assert.strictEqual(displayNickName(legacy), nicknameFromSeed('u7'));
    assert.strictEqual(publicNickName(legacy.nickName, legacy), nicknameFromSeed('u7'));
    // 没有 id 拿不到种子：保持原样
    assert.strictEqual(publicNickName('用户_090203'), '用户_090203');
    assert.strictEqual(displayNickName({ id: '7', nickName: '小王' }), '小王');
    // 长数字打码照旧
    assert.strictEqual(publicNickName('13812345678', { id: '1' }), '138******78');
  });

  it('用户提交的昵称：去空白、截到 20 字', () => {
    assert.strictEqual(normalizeNickName('  小王 '), '小王');
    assert.strictEqual(normalizeNickName(''), '');
    assert.strictEqual(normalizeNickName(null), '');
    assert.strictEqual(Array.from(normalizeNickName('一'.repeat(30))).length, 20);
  });
});
