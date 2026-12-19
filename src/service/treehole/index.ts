import { createHash } from 'crypto';
import { Provide, Inject, Config } from '@midwayjs/core';
import { TypeORMDataSourceManager } from '@midwayjs/typeorm';
import { R } from '../../common/base.error.utils';
import { sendAlertMail } from '../../mcp/payNotify';
import { AiProxyService } from '../ai/proxy';
import { EntitlementService } from '../entitlement';
import {
  CUSTOM_MOOD_MAX,
  IRIS_FIXED,
  LIMITS,
  MOODS,
  Mood,
  REACTIONS,
  ReactionType,
  ReplyMode,
  Verdict,
  aliasFor,
  bjDay,
  buildIrisPrompt,
  buildModerationPrompt,
  buildTalkPrompt,
  cleanTag,
  cleanText,
  crisisKeywordLevel,
  decide,
  hasContact,
  isBereavement,
  isReplyMode,
  maskCompanies,
  moodLabel,
  parseModeration,
  normalizeMood,
  promptOfDay,
  randomAlias,
  reactionsFor,
  ViewerState,
} from './rules';
import { SEED_NOTES } from './seedData';
import { TreeholeStore } from './store';
import { NoticeService } from '../notice';
import { publicNickName } from '../../common/leaderboard';
import { avatarSeedOf } from '../../common/avatar';
import { Face } from './rules';

/** 存储层与「初始内容是否已补齐」按进程共用（函数实例冷启动后只查一次）。 */
let sharedStore: TreeholeStore | null = null;
/** 换了数据源（单测里每组一个临时库）就重建，免得拿着别的连接 */
let sharedQuery: unknown = null;
let seeded: Promise<void> | null = null;

const FEELS = ['lighter', 'same', 'stuck'];

/** 求助卡片上的内容（前端照此展示；热线如实写可能占线）。 */
export const HELP_CARD = {
  title: '想找人聊聊的话',
  lines: [
    {
      name: '全国心理援助热线',
      value: '12356',
      note: '24 小时，高峰时段可能占线，多打几次',
    },
    { name: '希望 24 热线', value: '400-161-9995', note: '24 小时' },
    { name: '青少年服务热线', value: '12355', note: '团中央，白天接听' },
    { name: '学校', value: '本校心理中心或辅导员', note: '离你最近的真人' },
  ],
  urgent: '如果已经有具体的打算，或身边有危险的东西，请马上打 110 或 120。',
};

/** 管理后台里处理树洞的那一页。告警邮件里给这个链接；用户端没有审核入口 */
const ADMIN_URL = 'https://front-end-journey-manager.vercel.app/treehole';

@Provide()
export class TreeholeService {
  @Inject()
  dataSourceManager: TypeORMDataSourceManager;

  @Inject()
  aiProxy: AiProxyService;

  @Inject()
  entitlementService: EntitlementService;

  /** 内部 / 自测账号（和增长看板同一份名单），统计时排除 */
  @Config('growthInternalUserIds')
  internalUserIds: string[];

  /** 测试替身入口：会员判定 */
  memberCheck: ((userId: string) => Promise<boolean>) | null = null;

  /** 测试替身入口：模型调用（返回 null 表示不可用）与告警邮件 */
  llm:
    | ((
        system: string,
        user: string,
        userId: string,
        json: boolean,
        maxTokens: number
      ) => Promise<string | null>)
    | null = null;
  alert: (subject: string, text: string) => Promise<unknown> = (
    subject,
    text
  ) => sendAlertMail(process.env, subject, text);

  @Inject()
  noticeService: NoticeService;

  get store(): TreeholeStore {
    const ds = this.dataSourceManager.getDataSource('default');
    if (!sharedStore || sharedQuery !== ds.query) {
      sharedQuery = ds.query;
      seeded = null;
      sharedStore = new TreeholeStore((sql, params) => ds.query(sql, params));
    }
    // 署名：账号昵称（长串数字打码，和全站榜单同一套）+ 账号头像
    sharedStore.people = async ids => {
      const rows = (await ds.query(
        `SELECT id, phoneNumber, nickName, avatar FROM \`user\` WHERE phoneNumber IN (${ids
          .map(() => '?')
          .join(',')})`,
        ids
      )) as any[];
      const out = new Map<string, Face>();
      for (const u of rows || [])
        out.set(String(u.phoneNumber), {
          name: publicNickName(u.nickName, u),
          avatar: u.avatar || '',
          avatarSeed: avatarSeedOf(u),
        });
      return out;
    };
    // 树洞的回应同时进全站消息中心（铃铛）
    if (this.noticeService)
      sharedStore.onNotify = (u, kind, noteId, text, excerpt) =>
        this.noticeService.pushTreehole(u, kind, noteId, text, excerpt);
    return sharedStore;
  }

  /** 初始内容补齐：每个实例只做一次，失败不影响请求（下次请求再试）。TREEHOLE_SEED=0 可关。 */
  private async ready(): Promise<TreeholeStore> {
    const store = this.store;
    if (!seeded && process.env.TREEHOLE_SEED !== '0') {
      seeded = store
        .seedMissing(SEED_NOTES)
        .then(n => {
          if (n) console.log(`[treehole] 初始内容已写入 ${n} 张`);
        })
        .catch(e => {
          seeded = null;
          console.error(
            '[treehole] 初始内容写入失败（不影响使用）:',
            e?.message || e
          );
        });
    }
    if (seeded) await seeded;
    return store;
  }

  private async callLlm(
    system: string,
    user: string,
    userId: string,
    json: boolean,
    maxTokens: number,
    timeoutMs: number
  ): Promise<string | null> {
    if (this.llm) return this.llm(system, user, userId, json, maxTokens);
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.aiProxy
          .completeWith(system, user, {
            userId,
            module: 'treehole',
            json,
            maxTokens,
          })
          .then(r => r.content),
        new Promise<null>(resolve => {
          timer = setTimeout(() => resolve(null), timeoutMs);
        }),
      ]);
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * 审核一段文字：联系方式直接拒（让用户改），其余给出处理结论。
   * showHelp：命中了伤害自己的关键词，即使模型判断只是口头夸张、内容照常公开，
   * 也把求助卡片拿给作者看一眼（多给一次没有坏处，漏掉一次代价很大）。
   */
  private async moderate(
    kind: 'note' | 'comment',
    text: string,
    userId: string
  ): Promise<Verdict & { showHelp: boolean }> {
    if (hasContact(text))
      throw R.error('树洞里不能留联系方式和链接，去掉之后再发');
    const kw = crisisKeywordLevel(text);
    const { system, user } = buildModerationPrompt(kind, text);
    const raw = await this.callLlm(system, user, userId, true, 200, 7000);
    const verdict = decide(
      kw,
      raw ? parseModeration(raw) : null,
      isBereavement(text)
    );
    return { ...verdict, showHelp: !!verdict.crisis || kw >= 2 };
  }

  private alertFor(kind: string, v: Verdict, id: number, text: string): void {
    if (v.status !== 'pending') return;
    const urgent =
      v.crisis === 3 ? '【需要马上看】' : v.crisis === 2 ? '【今天要看】' : '';
    const label: Record<string, string> = {
      crisis3: '危机内容（有具体计划）',
      crisis2: '危机内容（明确念头）',
      attack: '点名攻击',
      privacy: '泄露隐私',
      ad: '广告引流',
      illegal: '违规内容',
      harsh: '评论不友善',
    };
    this.alert(
      `树洞${urgent}${kind}待处理：${label[v.risk] || v.risk}`,
      [
        `${kind} #${id}，机器判定：${label[v.risk] || v.risk}${
          v.note ? `（${v.note}）` : ''
        }`,
        '',
        text.slice(0, 600),
        '',
        v.crisis
          ? '这条内容没有公开，作者已经看到求助卡片。请到管理后台确认，必要时联系本人。'
          : '这条内容暂时只有作者自己能看到，请到管理后台放出或保持不公开。',
        `管理后台：${ADMIN_URL}`,
      ].join('\n')
    ).catch(() => undefined);
  }

  // ---------- 首页 ----------

  async home(userId?: string) {
    const store = await this.ready();
    const day = bjDay();
    const [stats, stage, unread, left] = await Promise.all([
      store.moodStats(),
      userId ? store.myStage(userId, day) : Promise.resolve(null),
      userId ? store.unreadCount(userId) : Promise.resolve(0),
      userId
        ? store
            .countRecent('treehole_note', userId)
            .then(n => Math.max(0, LIMITS.notesPerDay - n))
        : Promise.resolve(LIMITS.notesPerDay),
    ]);
    return {
      moods: MOODS.map(m => ({
        id: m.id,
        label: m.label,
        hint: m.hint,
        vent: m.vent,
        count: stats[m.id] || 0,
        prompts: m.prompts,
      })),
      /** 这个人走到哪一步：today 为 false 表示是之前选的，今天还没确认 */
      stage,
      /** 引导问题每天轮一句：前端用它在 prompts 里取今天的那句 */
      promptDay: Math.floor((Date.now() + 8 * 3600 * 1000) / 86400000),
      customMax: CUSTOM_MOOD_MAX,
      // 以下两个字段只为还没刷新页面的旧前端留着，不让它在发布的这几分钟里报错，下一版删掉
      checkin: null,
      question: { id: '', text: promptOfDay('custom') },
      unread,
      notesLeft: left,
      reactions: Object.fromEntries(
        Object.entries(REACTIONS).map(([k, v]) => [k, v])
      ),
      limits: {
        noteMax: LIMITS.noteMax,
        followupMax: LIMITS.followupMax,
        commentHugMax: LIMITS.commentHugMax,
        commentAdviceMax: LIMITS.commentAdviceMax,
      },
      help: HELP_CARD,
    };
  }

  /** 选一个状态（走到哪一步）。自己写的那几个字只有本人和管理后台看得到，写纸条时才会跟着公开。 */
  async checkin(userId: string, mood: unknown, text?: unknown) {
    const picked = this.pickMood(mood, text);
    const store = await this.ready();
    await store.checkin(userId, bjDay(), picked.mood, picked.text);
    const stats = await store.moodStats();
    return {
      mood: picked.mood,
      text: picked.text,
      count: stats[picked.mood] || 0,
      // 状态里写了伤害自己的话：把求助卡片拿给本人看
      help:
        picked.text && crisisKeywordLevel(picked.text) > 0
          ? HELP_CARD
          : undefined,
    };
  }

  /** 认出状态；自己写的顺手把公司名换掉、拦住联系方式。 */
  private pickMood(
    mood: unknown,
    text: unknown
  ): { mood: Mood; text: string | null } {
    const picked = normalizeMood(mood, cleanText(text, 40));
    if (!picked)
      throw R.error(
        mood === 'custom'
          ? '用几个字说说你现在的状态'
          : '先选一下你现在走到哪一步'
      );
    if (picked.text && hasContact(picked.text))
      throw R.error('状态里不能留联系方式和链接');
    return {
      mood: picked.mood,
      text: picked.text ? maskCompanies(picked.text) : null,
    };
  }

  async feed(p: {
    tab?: string;
    mood?: string;
    moodText?: string;
    offset?: number;
    userId?: string;
  }) {
    const store = await this.ready();
    const guest = !p.userId;
    // 旧前端的五个分栏：按状态看的两个归到 stage，其余都是全部
    let tab: 'stage' | 'all' = ['stage', 'foryou', 'same'].includes(
      String(p.tab)
    )
      ? 'stage'
      : 'all';
    let state: ViewerState | undefined;
    if (tab === 'stage') {
      // 走到哪一步以页面传来的为准（未登录的人也能选）；没传就用这个人自己选过的
      const picked =
        normalizeMood(p.mood, p.moodText) ||
        (p.userId ? await store.myStage(p.userId, bjDay()) : null);
      if (!picked) tab = 'all';
      else
        state = {
          mood: picked.mood,
          ...(p.userId ? await store.viewerExtras(p.userId) : {}),
        };
    }
    const r = await store.feed({
      tab,
      viewerId: p.userId,
      state,
      // 未登录只给第一屏预览
      offset: guest ? 0 : Number(p.offset) || 0,
      limit: guest ? LIMITS.guestPreview : 12,
    });
    return {
      ...r,
      tab,
      hasMore: guest ? false : r.hasMore,
      locked: guest && r.total > r.items.length,
      // 这一屏是按什么排的，前端照着说给用户听
      basis: state,
    };
  }

  async detail(id: number, userId: string) {
    const store = await this.ready();
    const d = await store.noteDetail(id, userId);
    if (!d) throw R.error('这张纸条不在了，或者只有洞主自己能看');
    const crisis =
      d.note.mine && (d.risk === 'crisis2' || d.risk === 'crisis3');
    // 和 Iris 的对话只有洞主本人看得到
    let talk:
      | {
          items: { role: 'user' | 'iris'; content: string; time: number }[];
          left: number;
          member: boolean;
        }
      | undefined;
    if (d.note.mine) {
      const [items, member] = await Promise.all([
        store.talkList(id),
        this.isMember(userId),
      ]);
      const cap = member ? LIMITS.talkMember : LIMITS.talkFree;
      talk = {
        items,
        left: Math.max(0, cap - items.filter(i => i.role === 'user').length),
        member,
      };
    }
    return {
      ...d,
      risk: undefined,
      help: crisis ? HELP_CARD : undefined,
      canComment: d.note.replyMode !== 'quiet',
      talk,
    };
  }

  // ---------- 写纸条 ----------

  async createNote(
    userId: string,
    body: {
      mood?: unknown;
      content?: unknown;
      replyMode?: unknown;
      visibility?: unknown;
      wantIris?: unknown;
      tag?: unknown;
      moodText?: unknown;
    }
  ) {
    const store = await this.ready();
    const picked = this.pickMood(body.mood, body.moodText);
    const raw = cleanText(body.content, LIMITS.noteMax);
    if (raw.length < LIMITS.noteMin) throw R.error('再多写两个字');
    const visibility = body.visibility === 'private' ? 'private' : 'public';
    // 网络重试或连点：两分钟内一模一样的内容认作同一张
    const dup = await store.recentDuplicate(userId, raw);
    if (dup) {
      const crisis = dup.risk === 'crisis2' || dup.risk === 'crisis3';
      return {
        id: Number(dup.id),
        status: dup.status,
        visibility: dup.visibility,
        held: dup.status === 'pending',
        help: crisis ? HELP_CARD : undefined,
      };
    }
    if (
      (await store.countRecent('treehole_note', userId)) >= LIMITS.notesPerDay
    ) {
      throw R.error(
        `一天最多写 ${LIMITS.notesPerDay} 张纸条，明天再来。还没说完的可以先写下来撕掉`
      );
    }
    const replyMode: ReplyMode = isReplyMode(body.replyMode)
      ? body.replyMode
      : 'hug';
    // 自己写的状态会跟着纸条公开，和正文一起过审
    const v = await this.moderate(
      'note',
      picked.text ? `（状态：${picked.text}）\n${raw}` : raw,
      userId
    );
    // 只留给自己的纸条不需要等人工放出；危机内容照样给求助卡片并通知管理员
    const status = visibility === 'private' ? 'approved' : v.status;
    const id = await store.createNote({
      userId,
      alias: randomAlias(),
      mood: picked.mood,
      moodText: picked.text,
      content: maskCompanies(raw),
      rawContent: raw,
      replyMode,
      visibility,
      status,
      risk: v.risk,
      riskNote: v.note,
      tag: cleanTag(body.tag),
      wantIris: body.wantIris !== false,
    });
    if (visibility === 'public' || v.crisis) this.alertFor('纸条', v, id, raw);
    return {
      id,
      status,
      visibility,
      // 审核结论只告诉作者「公开了没有」，不给标签
      held: status === 'pending',
      help: v.showHelp ? HELP_CARD : undefined,
    };
  }

  async followup(
    userId: string,
    body: { noteId?: unknown; content?: unknown; mood?: unknown }
  ) {
    const store = await this.ready();
    const parent = await store.noteRow(Number(body.noteId));
    if (
      !parent ||
      parent.parent_id ||
      String(parent.user_id) !== String(userId) ||
      parent.status === 'removed'
    )
      throw R.error('只能给自己的纸条写后续');
    const raw = cleanText(body.content, LIMITS.followupMax);
    if (raw.length < LIMITS.noteMin) throw R.error('再多写两个字');
    if (
      (await store.countRecent('treehole_note', userId)) >=
      LIMITS.notesPerDay + 3
    )
      throw R.error('今天写得够多了，明天再补后续');
    const v = await this.moderate('note', raw, userId);
    const status = parent.visibility === 'private' ? 'approved' : v.status;
    // 后续跟着原来那张的状态走
    const id = await store.createNote({
      userId,
      alias: parent.alias,
      mood: parent.mood,
      moodText: parent.mood_text,
      content: maskCompanies(raw),
      rawContent: raw,
      replyMode: 'quiet',
      visibility: parent.visibility,
      status,
      risk: v.risk,
      riskNote: v.note,
      parentId: Number(parent.id),
      wantIris: false,
    });
    if (parent.visibility === 'public' || v.crisis)
      this.alertFor('后续', v, id, raw);
    if (
      status === 'approved' &&
      parent.visibility === 'public' &&
      parent.status === 'approved'
    ) {
      const who = await store.reactors(Number(parent.id), userId);
      await Promise.all(
        who.map(u =>
          store.notify(
            u,
            'followup',
            Number(parent.id),
            '你回应过的一张纸条有后续了'
          )
        )
      );
    }
    return {
      id,
      held: status === 'pending',
      help: v.showHelp ? HELP_CARD : undefined,
    };
  }

  /** 生成 Iris 回信（洞主本人触发；已有回信直接返回）。 */
  async iris(userId: string, noteId: number) {
    const store = await this.ready();
    const row = await store.noteRow(noteId);
    if (!row || String(row.user_id) !== String(userId))
      throw R.error('只能给自己的纸条要回信');
    if (row.iris_reply) return { text: row.iris_reply, ai: true };
    if (!row.want_iris) return { text: null, ai: true };
    let text: string | null = null;
    if (row.risk === 'crisis2' || row.risk === 'crisis3')
      text = IRIS_FIXED.crisis;
    else if (isBereavement(row.content)) text = IRIS_FIXED.bereavement;
    else {
      const { system, user } = buildIrisPrompt({
        mood: row.mood,
        moodText: row.mood_text,
        replyMode: row.reply_mode,
        content: row.content,
      });
      const out = await this.callLlm(system, user, userId, false, 400, 20000);
      const cleaned = cleanText(out, 600);
      if (cleaned && cleaned.includes('转人工')) text = IRIS_FIXED.crisis;
      else if (cleaned.length >= 20) text = maskCompanies(cleaned);
    }
    if (!text) return { text: null, ai: true, retry: true };
    await store.setIris(noteId, text);
    return { text, ai: true };
  }

  private async isMember(userId: string): Promise<boolean> {
    if (this.memberCheck) return this.memberCheck(userId);
    try {
      return await this.entitlementService.isMember(userId);
    } catch {
      return false;
    }
  }

  /**
   * 洞主和 Iris 接着聊。非会员每张纸条 3 句，会员 30 句（用模型的地方都要有上限）。
   * 提到伤害自己：不让模型发挥，用固定的话、给求助卡片、通知管理员。
   */
  async talk(userId: string, noteId: number, message: unknown) {
    const store = await this.ready();
    const row = await store.noteRow(noteId);
    if (
      !row ||
      row.parent_id ||
      String(row.user_id) !== String(userId) ||
      row.status === 'removed'
    )
      throw R.error('只能在自己的纸条下和 Iris 聊');
    const text = cleanText(message, LIMITS.talkMax);
    if (text.length < 1) throw R.error('写点什么再发');
    const [history, member, today] = await Promise.all([
      store.talkList(noteId),
      this.isMember(userId),
      store.talkCountRecent(userId),
    ]);
    const cap = member ? LIMITS.talkMember : LIMITS.talkFree;
    const used = history.filter(h => h.role === 'user').length;
    if (used >= cap) {
      throw R.error(
        member
          ? '这张纸条下聊得够多了，换一张新的纸条接着说'
          : `这张纸条下可以和 Iris 聊 ${LIMITS.talkFree} 句，会员可以聊 ${LIMITS.talkMember} 句`
      );
    }
    if (today >= LIMITS.talkPerDay)
      throw R.error('今天和 Iris 聊得够多了，明天再来');
    let reply: string | null = null;
    let crisis =
      crisisKeywordLevel(text) >= 2 ||
      row.risk === 'crisis2' ||
      row.risk === 'crisis3';
    if (!crisis) {
      const { system, user } = buildTalkPrompt({
        mood: row.mood,
        moodText: row.mood_text,
        replyMode: row.reply_mode,
        content: row.content,
        letter: row.iris_reply,
        history,
        message: text,
      });
      const out = cleanText(
        await this.callLlm(system, user, userId, false, 300, 20000),
        500
      );
      if (out.includes('转人工')) crisis = true;
      else if (out.length >= 4) reply = maskCompanies(out);
    }
    if (crisis) {
      reply = IRIS_FIXED.crisis;
      this.alert(
        '树洞【今天要看】和 Iris 的对话里出现危机内容',
        [
          `纸条 #${noteId}，账号 ${userId}`,
          '',
          text.slice(0, 600),
          '',
          `作者已经看到求助卡片。管理后台：${ADMIN_URL}`,
        ].join('\n')
      ).catch(() => undefined);
    }
    // 模型没回上：不记这一句、不占次数，让用户再发一次
    if (!reply) throw R.error('Iris 这会儿没回上，过一会儿再发一次');
    await store.talkAdd(noteId, userId, 'user', text);
    await store.talkAdd(noteId, userId, 'iris', reply);
    return {
      reply,
      left: Math.max(0, cap - used - 1),
      member,
      help: crisis ? HELP_CARD : undefined,
    };
  }

  async feel(userId: string, noteId: number, feel: unknown) {
    if (!FEELS.includes(String(feel))) throw R.error('没有这个选项');
    const store = await this.ready();
    return { ok: await store.setFeel(noteId, userId, String(feel)) };
  }

  /** 撕掉的纸条：不收正文，只记状态、字数和写完的感受。未登录也可以用。 */
  async vent(
    userId: string | undefined,
    body: { mood?: unknown; length?: unknown; feel?: unknown }
  ) {
    const store = await this.ready();
    await store.logVent({
      userId,
      mood: normalizeMood(body.mood, '-')?.mood || '',
      length: Number(body.length) || 0,
      feel: FEELS.includes(String(body.feel)) ? String(body.feel) : null,
    });
    return { ok: true };
  }

  async comforted(userId: string, noteId: number) {
    const store = await this.ready();
    const ok = await store.setComforted(noteId, userId);
    if (ok) {
      const who = await store.commenters(noteId, userId);
      await Promise.all(
        who.map(u =>
          store.notify(u, 'comforted', noteId, '洞主说，有被你安慰到')
        )
      );
    }
    return { ok };
  }

  async removeNote(userId: string, noteId: number) {
    const store = await this.ready();
    return { ok: await store.removeNote(noteId, userId) };
  }

  // ---------- 回应与评论 ----------

  async react(
    userId: string,
    body: { noteId?: unknown; type?: unknown; phrase?: unknown }
  ) {
    const store = await this.ready();
    const row = await store.noteRow(Number(body.noteId));
    if (
      !row ||
      row.parent_id ||
      row.status !== 'approved' ||
      row.visibility !== 'public' ||
      Number(row.age_min) < 0
    )
      throw R.error('这张纸条不在了');
    const type = String(body.type) as ReactionType;
    if (!reactionsFor(row.mood).includes(type))
      throw R.error('这张纸条下没有这个回应');
    let phrase: string | null = null;
    if (body.phrase != null && body.phrase !== '') {
      phrase = String(body.phrase);
      if (!REACTIONS[type].phrases.includes(phrase))
        throw R.error('只能送现成的那几句');
    }
    const r = await store.toggleReaction(Number(row.id), userId, type, phrase);
    if (r.on && String(row.user_id) !== String(userId)) {
      if (phrase)
        await store.notify(
          String(row.user_id),
          'phrase',
          Number(row.id),
          `有人对你说：${phrase}`
        );
      else if (r.first)
        await store.notify(
          String(row.user_id),
          'react',
          Number(row.id),
          `有人给了你一个「${REACTIONS[type].label}」`
        );
    }
    return { on: r.on };
  }

  async comment(userId: string, body: { noteId?: unknown; content?: unknown }) {
    const store = await this.ready();
    const row = await store.noteRow(Number(body.noteId));
    if (
      !row ||
      row.parent_id ||
      row.status !== 'approved' ||
      row.visibility !== 'public' ||
      Number(row.age_min) < 0
    )
      throw R.error('这张纸条不在了');
    const isOwner = String(row.user_id) === String(userId);
    if (row.reply_mode === 'quiet')
      throw R.error('洞主只想说出来，这张纸条不收评论。可以点一个回应');
    const max =
      row.reply_mode === 'advice'
        ? LIMITS.commentAdviceMax
        : LIMITS.commentHugMax;
    const raw = cleanText(body.content, 1000);
    if (raw.length < 1) throw R.error('写点什么再发');
    if (raw.length > max)
      throw R.error(
        row.reply_mode === 'advice'
          ? `评论最多 ${max} 个字`
          : `洞主只想被陪一下，评论最多 ${max} 个字`
      );
    if (
      (await store.countRecent('treehole_comment', userId)) >=
      LIMITS.commentsPerDay
    )
      throw R.error('今天评论得够多了，明天再来');
    const v = await this.moderate('comment', raw, userId);
    const id = await store.addComment({
      noteId: Number(row.id),
      userId,
      alias: aliasFor(`${row.id}:${userId}`),
      content: maskCompanies(raw),
      rawContent: raw,
      status: v.status,
      risk: v.risk,
      riskNote: v.note,
      isOwner,
      isAdmin: false,
    });
    this.alertFor('评论', v, id, raw);
    if (v.status === 'approved' && !isOwner) {
      await store.notify(
        String(row.user_id),
        'comment',
        Number(row.id),
        '有人回了你的纸条',
        maskCompanies(raw).slice(0, 120)
      );
    }
    return {
      id,
      held: v.status === 'pending',
      help: v.showHelp ? HELP_CARD : undefined,
    };
  }

  async removeComment(userId: string, commentId: number) {
    const store = await this.ready();
    return { ok: await store.removeComment(commentId, userId) };
  }

  async report(
    userId: string,
    body: { targetType?: unknown; targetId?: unknown; reason?: unknown }
  ) {
    const store = await this.ready();
    const targetType = body.targetType === 'comment' ? 'comment' : 'note';
    const targetId = Number(body.targetId);
    if (!targetId) throw R.error('举报的内容不存在');
    const reason = cleanText(body.reason, 200) || '没有填写原因';
    const r = await store.report({ targetType, targetId, userId, reason });
    if (r.fresh) {
      this.alert(
        `树洞有新举报${r.hidden ? '（已自动折叠）' : ''}`,
        [
          `${
            targetType === 'note' ? '纸条' : '评论'
          } #${targetId} 被举报，累计 ${r.count} 人。`,
          `原因：${reason}`,
          `管理后台：${ADMIN_URL}`,
        ].join('\n')
      ).catch(() => undefined);
    }
    return { ok: true };
  }

  // ---------- 我的树洞与通知 ----------

  async mine(userId: string) {
    const store = await this.ready();
    return store.mine(userId);
  }

  async notices(userId: string) {
    const store = await this.ready();
    return { items: await store.notices(userId) };
  }

  /** 只查未读数；不触发初始内容写入，页头调用要快 */
  async unread(userId: string) {
    return { unread: await this.store.unreadCount(userId) };
  }

  async readNotices(userId: string) {
    const store = await this.ready();
    await store.markRead(userId);
    await this.noticeService?.markTreeholeRead(userId);
    return { ok: true };
  }

  // ---------- 审核台 ----------

  async adminQueue() {
    const store = await this.ready();
    const [queue, overview] = await Promise.all([
      store.adminQueue(),
      store.adminOverview(),
    ]);
    return { ...queue, overview, moodLabels: this.moodLabels() };
  }

  /** 状态的名字跟着后端走，管理后台不用自己再抄一份 */
  private moodLabels(): Record<string, string> {
    return Object.fromEntries(MOODS.map(m => [m.id, m.label]));
  }

  /** 管理后台「数据」：近 N 天的行为和内容数据，内部账号不算 */
  async adminStats(days: unknown) {
    const store = await this.ready();
    const stats = await store.adminStats(
      Number(days) || 7,
      this.internalUserIds || []
    );
    return { ...stats, moodLabels: this.moodLabels() };
  }

  /**
   * 导出埋点明细。用户标识换成不可逆的短码：同一个人始终是同一个码，
   * 够做「一个人前后做了什么」的分析，但导出的文件里没有手机号和 IP。
   */
  async adminExport(days: unknown) {
    const store = await this.ready();
    const list = await store.adminEvents(
      Number(days) || 7,
      this.internalUserIds || []
    );
    const code = (id: string | null) =>
      id
        ? (id.startsWith('guest:') ? 'g_' : 'u_') +
          createHash('sha256')
            .update(`treehole:${id}`)
            .digest('hex')
            .slice(0, 10)
        : '';
    return {
      rows: list.map(r => ({
        time: r.time,
        user: code(r.userId),
        event: r.event,
        props: r.props,
      })),
    };
  }

  async adminReview(body: {
    targetType?: unknown;
    id?: unknown;
    action?: unknown;
  }) {
    const store = await this.ready();
    const action = String(body.action);
    if (!['approve', 'reject', 'hide'].includes(action))
      throw R.error('没有这个操作');
    const targetType = body.targetType === 'comment' ? 'comment' : 'note';
    const r = await store.adminReview({
      targetType,
      id: Number(body.id),
      action: action as 'approve' | 'reject' | 'hide',
    });
    if (!r) throw R.error('处理不了：内容不存在，或者是不允许公开的危机内容');
    if (targetType === 'note' && action === 'approve')
      await store.notify(
        r.userId,
        'approved',
        r.noteId,
        '你的纸条已经贴到墙上了'
      );
    // 不静默处理：没公开也告诉作者一声（不给违规标签）
    if (targetType === 'note' && action !== 'approve')
      await store.notify(
        r.userId,
        'held',
        r.noteId,
        '你的一张纸条没有公开，现在只有你自己能看见'
      );
    return { ok: true };
  }

  async adminSeeds(hidden: boolean) {
    const store = await this.ready();
    return { changed: await store.setSeedsHidden(hidden) };
  }

  /** 管理后台看一张纸条：没公开的、被折叠的也能看，带上评论和后续 */
  async adminNote(id: number) {
    const store = await this.ready();
    const d = await store.noteDetail(id, undefined, true);
    const row = d && (await store.noteRow(id));
    if (!d || !row) throw R.error('没有这张纸条');
    // 用户端只有洞主本人拿得到状态；管理后台要靠它判断能不能回帖
    return {
      ...d,
      note: { ...d.note, status: row.status, visibility: row.visibility },
    };
  }

  /**
   * 以「树洞管理员」的身份回一张纸条。只能从管理后台回，不占评论限额、不过机审，
   * 「只想说出来」的纸条也能回（常见用法是危机内容之后的一句关照）。
   */
  async adminReply(
    adminId: string,
    body: { noteId?: unknown; content?: unknown }
  ) {
    const store = await this.ready();
    const row = await store.noteRow(Number(body.noteId));
    if (
      !row ||
      row.parent_id ||
      row.status !== 'approved' ||
      row.visibility !== 'public'
    )
      throw R.error('这张纸条没有公开，回了洞主也看不到');
    const raw = cleanText(body.content, 1000);
    if (raw.length < 1) throw R.error('写点什么再发');
    const id = await store.addComment({
      noteId: Number(row.id),
      userId: adminId || 'admin',
      alias: '树洞管理员',
      content: raw,
      rawContent: raw,
      status: 'approved',
      risk: 'none',
      isOwner: false,
      isAdmin: true,
    });
    await store.notify(
      String(row.user_id),
      'comment',
      Number(row.id),
      '树洞管理员回了你的纸条'
    );
    return { id };
  }
}

export { moodLabel };
