import * as assert from 'assert';
import {
  LIMITS,
  MOODS,
  QUESTIONS,
  REACTIONS,
  aliasFor,
  buildIrisPrompt,
  cleanTag,
  cleanText,
  crisisKeywordLevel,
  decide,
  hasContact,
  isBereavement,
  maskCompanies,
  parseModeration,
  questionOfDay,
  rankFeed,
  reactionsFor,
  seedRamp,
} from '../src/service/treehole/rules';
import { SEED_NOTES } from '../src/service/treehole/seedData';

describe('树洞规则', () => {
  it('回应跟着心情换：好消息只有恭喜和蹭蹭，发泄类把帮你骂排第一', () => {
    assert.deepStrictEqual(reactionsFor('good'), ['congrats', 'rub']);
    assert.strictEqual(reactionsFor('fail')[0], 'curse');
    assert.strictEqual(reactionsFor('sleepless')[0], 'hug');
    assert.ok(!reactionsFor('fail').includes('congrats'));
    for (const m of MOODS) for (const t of reactionsFor(m.id)) assert.ok(REACTIONS[t].phrases.length >= 3);
  });

  it('花名：同一个种子永远同一个名字，不同种子大概率不同', () => {
    assert.strictEqual(aliasFor('12:u1'), aliasFor('12:u1'));
    const names = new Set(Array.from({ length: 200 }, (_, i) => aliasFor(`n${i}:u`)));
    assert.ok(names.size > 120);
  });

  it('公司名换成某厂，不误伤普通词', () => {
    assert.strictEqual(maskCompanies('字节二面挂了，腾讯还在泡'), '某厂二面挂了，某厂还在泡');
    assert.strictEqual(maskCompanies('面了阿里、美团和京东'), '面了某厂');
    assert.strictEqual(maskCompanies('ByteDance 没有，TikTok 有'), 'ByteDance 没有，某厂 有');
    for (const keep of ['这个数组占 4 个字节数', '理想的工作', '吃个苹果', '百度一下就知道', '喝小米粥', '中国移动硬盘'.replace('中国', '')]) {
      assert.strictEqual(maskCompanies(keep), keep, keep);
    }
  });

  it('联系方式和外链会被认出来，正常吐槽不会', () => {
    for (const bad of ['加我微信 abc_12345 聊', 'vx：hello2026', '我手机 13812345678', 'QQ群 123456789', '看这个 https://x.cn/a', '发我邮箱 a.b@qq.com', '内推码 AB12CD']) {
      assert.ok(hasContact(bad), bad);
    }
    for (const ok of ['内推我的学长把我微信删了', 'HR 说十分钟后回电话', '投了 140 多份，面了 31 场', '笔试 ak 了也挂', 'Node.js 写的服务']) {
      assert.ok(!hasContact(ok), ok);
    }
  });

  it('危机关键词分级；口头夸张留给模型判', () => {
    assert.strictEqual(crisisKeywordLevel('我已经想好了，今晚就从天台跳下去'), 3);
    assert.strictEqual(crisisKeywordLevel('安眠药攒够了'), 3);
    assert.strictEqual(crisisKeywordLevel('真的不想活了'), 2);
    assert.strictEqual(crisisKeywordLevel('活着没什么意思'), 2);
    assert.strictEqual(crisisKeywordLevel('面试挂了好烦，毕业后事情又多，今天面试跳槽的问题没答好'), 0);
    assert.ok(isBereavement('上周我爷爷去世了，还要面试'));
    assert.ok(!isBereavement('面试官走了'));
  });

  it('关键词与模型结果合成处理结论', () => {
    const none = parseModeration('{"risk":"none","bereavement":false,"reason":""}');
    // 「累得想死」命中二级关键词，模型判 none → 放行
    assert.strictEqual(decide(2, none, false).status, 'approved');
    // 三级关键词，模型判 none → 仍按二级留人工
    assert.deepStrictEqual([decide(3, none, false).status, decide(3, none, false).crisis], ['pending', 2]);
    // 模型不可用：关键词干净放行并留痕，命中则按命中级别
    assert.strictEqual(decide(0, null, false).status, 'approved');
    assert.ok(decide(0, null, false).note.startsWith('模型不可用'));
    assert.strictEqual(decide(2, null, false).risk, 'crisis2');
    assert.strictEqual(decide(3, null, false).risk, 'crisis3');
    // 模型判出别的风险
    assert.strictEqual(decide(0, parseModeration('```json\n{"risk":"ad","reason":"引流"}\n```'), false).risk, 'ad');
    assert.strictEqual(decide(0, parseModeration('{"risk":"crisis3"}'), false).crisis, 3);
    assert.strictEqual(parseModeration('不是 JSON'), null);
    assert.strictEqual(parseModeration('{"risk":"whatever"}'), null);
  });

  it('今晚一问按北京日期轮转，两周一轮', () => {
    const d = new Date('2026-12-01T16:30:00Z'); // 北京 12/02 00:30
    const q = questionOfDay(d);
    assert.ok(QUESTIONS.some(x => x.id === q.id));
    assert.notStrictEqual(questionOfDay(new Date('2026-12-01T15:30:00Z')).id, q.id);
    assert.strictEqual(questionOfDay(new Date(d.getTime() + 14 * 86400000)).id, q.id);
  });

  it('排序：还没人接住的真实纸条顶在前面，初始内容靠后', () => {
    const rows = [
      { id: 1, ageHours: 1, responses: 0, isSeed: true },
      { id: 2, ageHours: 30, responses: 0, isSeed: false },
      { id: 3, ageHours: 5, responses: 4, isSeed: false },
      { id: 4, ageHours: 100, responses: 0, isSeed: false },
    ];
    assert.deepStrictEqual(rankFeed(rows).map(r => r.id), [2, 3, 1, 4]);
  });

  it('初始内容自带的回应数慢慢长出来', () => {
    assert.strictEqual(seedRamp(10, -1), 0);
    assert.ok(seedRamp(10, 0.5) <= 2);
    assert.strictEqual(seedRamp(10, 40), 10);
  });

  it('文本整理与身份标签', () => {
    assert.strictEqual(cleanText('  a\r\n\n\n\nb​  ', 100), 'a\n\nb');
    assert.strictEqual(cleanText('x'.repeat(50), 10).length, 10);
    assert.strictEqual(cleanTag('27届 · 后端'), '27届 · 后端');
    assert.strictEqual(cleanTag('某某大学 计算机'), null);
    assert.strictEqual(cleanTag(''), null);
  });

  it('Iris 提示词：不要建议的模式里明确禁止给建议', () => {
    const quiet = buildIrisPrompt({ mood: 'fail', replyMode: 'quiet', content: '挂了' });
    assert.ok(quiet.system.includes('不要给建议'));
    const advice = buildIrisPrompt({ mood: 'offer', replyMode: 'advice', content: '怎么选' });
    assert.ok(advice.system.includes('只给一条'));
    assert.ok(buildIrisPrompt({ mood: 'good', replyMode: 'hug', content: '上岸了' }).system.includes('好消息'));
  });
});

describe('树洞初始内容', () => {
  it('key 唯一，数量在一百张左右', () => {
    const keys = new Set(SEED_NOTES.map(s => s.key));
    assert.strictEqual(keys.size, SEED_NOTES.length);
    assert.ok(SEED_NOTES.length >= 90 && SEED_NOTES.length <= 110, String(SEED_NOTES.length));
  });

  it('每一张都过得了自己的审核规则', () => {
    for (const s of SEED_NOTES) {
      const texts = [s.content, ...(s.comments || []).map(c => c.text), s.followup?.text || '', s.iris || ''].filter(Boolean);
      for (const t of texts) {
        assert.strictEqual(maskCompanies(t), t, `${s.key} 出现公司名：${t}`);
        assert.ok(!hasContact(t), `${s.key} 出现联系方式：${t}`);
        assert.strictEqual(crisisKeywordLevel(t), 0, `${s.key} 命中危机关键词：${t}`);
      }
      assert.ok(s.content.length <= LIMITS.noteMax);
    }
  });

  it('回应种类和评论区模式与纸条一致', () => {
    for (const s of SEED_NOTES) {
      const allowed = reactionsFor(s.mood);
      for (const t of Object.keys(s.reacts)) assert.ok(allowed.includes(t as any), `${s.key} 不该有 ${t}`);
      if (s.mode === 'quiet') assert.strictEqual((s.comments || []).length, 0, `${s.key} 关了评论却带评论`);
      const max = s.mode === 'advice' ? LIMITS.commentAdviceMax : LIMITS.commentHugMax;
      for (const c of s.comments || []) assert.ok(c.text.length <= max, `${s.key} 评论超长`);
      if (s.q) assert.ok(QUESTIONS.some(q => q.id === s.q), `${s.key} 的问题不存在`);
    }
  });

  it('上线时墙上有六十张以上，之后四周每天都有新的', () => {
    const past = SEED_NOTES.filter(s => s.offsetMin <= 0);
    const future = SEED_NOTES.filter(s => s.offsetMin > 0).map(s => s.offsetMin / 1440).sort((a, b) => a - b);
    assert.ok(past.length >= 60);
    assert.ok(future.length >= 30);
    assert.ok(future[future.length - 1] >= 25);
    for (let i = 1; i < future.length; i++) assert.ok(future[i] - future[i - 1] <= 1.2, `第 ${future[i]} 天前断更`);
    // 每个问题在上线时至少有两个回答
    for (const q of QUESTIONS) assert.ok(past.filter(s => s.q === q.id).length >= 2, q.id);
  });
});
