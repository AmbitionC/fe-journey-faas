import { Config, Inject, Provide } from '@midwayjs/core';
import { InjectEntityModel } from '@midwayjs/typeorm';
import { In, Repository } from 'typeorm';
import fetch from 'node-fetch';
import { RedisService } from '@midwayjs/redis';
import { UserEntity } from '../../entity/user';
import { EntitlementService } from '../entitlement';
import { PublicProfileService } from '../publicProfile';
import { avatarSeedOf } from '../../common/avatar';
import { displayNickName } from '../../common/nickname';
import {
  beijingMonthStart,
  isRankingExcluded,
  publicNickName,
} from '../../common/leaderboard';
import { beijingDate } from '../../common/readingQuota';
import { R } from '../../common/base.error.utils';
import { AiProxyService } from '../ai/proxy';
import {
  OPEN_MIN_CHARS,
  OpenGrade,
  buildAiAnswerPrompt,
  buildGradePrompt,
  countChars,
  openMaxChars,
  parseGrade,
} from '../../common/qbankOpen';
import {
  PickFilter,
  QBANK_DAILY_FREE,
  QBANK_FREE_GRADES,
  QBANK_MAX_PICK,
  QbankIndexEntry,
  QbankPaper,
  QbankQuestion,
  QbankTrack,
  countTree,
  decideAnswer,
  groupShuffle,
  isOpen,
  isCorrect,
  matches,
  normChoice,
  paperOf,
  publicQuestion,
  validPaper,
} from '../../common/qbank';

const GH_API_BASE =
  process.env.GITHUB_API_BASE ||
  'https://api.github.com/repos/Chen-Hao-190408/front-end-journey';
const GH_TOKEN = process.env.GITHUB_TOKEN || '';
/** 读哪个分支（默认仓库默认分支；本地联调可设成功能分支） */
const QBANK_REF = process.env.QBANK_REF || '';
/** 发布文件在 Redis 里的副本多久向 GitHub 刷新一次；GitHub 抖动时继续用旧副本 */
const REFRESH_MS = 15 * 60 * 1000;
const MEM_MS = 5 * 60 * 1000;

interface Cached<T> {
  at: number;
  data: T;
}

/**
 * 题库：题目从 resource 仓 qbank/<track>/ 读（GitHub → Redis 副本 → 进程内缓存），
 * 作答记录落 MySQL（qbank_attempt 每人每题一行，qbank_log 每次作答一行，供看板与埋点）。
 * 两张表 CREATE TABLE IF NOT EXISTS 自建（主库 synchronize=false）。
 */
@Provide()
export class QbankService {
  @Config('growthInternalUserIds')
  internalUserIds: string[];

  @InjectEntityModel(UserEntity)
  userModel: Repository<UserEntity>;

  @Inject()
  redisService: RedisService;

  @Inject()
  entitlementService: EntitlementService;

  @Inject()
  publicProfileService: PublicProfileService;

  @Inject()
  aiProxy: AiProxyService;

  /** 测试替身：(system, user, maxTokens) → 模型输出 */
  llm?: (system: string, user: string, maxTokens: number) => Promise<string | null>;

  private static mem = new Map<string, Cached<any>>();
  private schemaReady: Promise<void> | null = null;

  private q(sql: string, params: any[] = []): Promise<any[]> {
    return this.userModel.manager.query(sql, params);
  }

  ensureSchema(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = Promise.all([
        this.q(`CREATE TABLE IF NOT EXISTS qbank_attempt (
          id INT AUTO_INCREMENT PRIMARY KEY,
          user_id VARCHAR(64) NOT NULL,
          track VARCHAR(16) NOT NULL,
          qid VARCHAR(48) NOT NULL,
          paper VARCHAR(40) NOT NULL,
          module VARCHAR(24) NOT NULL,
          qtype VARCHAR(24) NOT NULL,
          point VARCHAR(32) NOT NULL,
          first_choice VARCHAR(8) NOT NULL,
          first_correct TINYINT NOT NULL,
          last_choice VARCHAR(8) NOT NULL,
          last_correct TINYINT NOT NULL,
          attempts INT NOT NULL DEFAULT 1,
          wrong_active TINYINT NOT NULL DEFAULT 0,
          first_day CHAR(10) NOT NULL,
          first_at DATETIME NOT NULL,
          last_at DATETIME NOT NULL,
          UNIQUE KEY uk_qbank_attempt (user_id, qid),
          KEY idx_qbank_day (user_id, first_day),
          KEY idx_qbank_track (track, last_at)
        ) DEFAULT CHARSET=utf8mb4`),
        this.q(`CREATE TABLE IF NOT EXISTS qbank_log (
          id INT AUTO_INCREMENT PRIMARY KEY,
          user_id VARCHAR(64) NOT NULL,
          track VARCHAR(16) NOT NULL,
          qid VARCHAR(48) NOT NULL,
          choice VARCHAR(8) NOT NULL,
          correct TINYINT NOT NULL,
          ms INT NOT NULL DEFAULT 0,
          is_new TINYINT NOT NULL,
          member TINYINT NOT NULL,
          mode VARCHAR(16) NOT NULL DEFAULT '',
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          KEY idx_qbank_log_at (created_at),
          KEY idx_qbank_log_user (user_id, created_at)
        ) DEFAULT CHARSET=utf8mb4`),
        // 主观题：每人每题只留最后一次作答和打分
        this.q(`CREATE TABLE IF NOT EXISTS qbank_open (
          id INT AUTO_INCREMENT PRIMARY KEY,
          user_id VARCHAR(64) NOT NULL,
          track VARCHAR(16) NOT NULL,
          qid VARCHAR(48) NOT NULL,
          answer_text MEDIUMTEXT NOT NULL,
          score INT NOT NULL,
          result TEXT NOT NULL,
          updated_at DATETIME NOT NULL,
          UNIQUE KEY uk_qbank_open (user_id, qid)
        ) DEFAULT CHARSET=utf8mb4`),
      ])
        .then(() => undefined)
        .catch(e => {
          this.schemaReady = null;
          throw e;
        });
    }
    return this.schemaReady;
  }

  // ---------------- 题目数据 ----------------

  private async ghRaw(path: string): Promise<string> {
    const res = await fetch(
      `${GH_API_BASE}/contents/${encodeURI(path)}${
        QBANK_REF ? `?ref=${encodeURIComponent(QBANK_REF)}` : ''
      }`,
      {
        headers: {
          Accept: 'application/vnd.github.raw',
          ...(GH_TOKEN ? { Authorization: `token ${GH_TOKEN}` } : {}),
        },
        // 千题册一本 1MB 上下，杭州到 GitHub 8 秒常拉不完（pdtl 1.2MB 12/11 就因此没上线）
        timeout: 30000,
      } as any
    );
    if (!res.ok) throw new Error(`GitHub ${path} → ${res.status}`);
    return res.text();
  }

  /** 读一个发布文件：进程内 5 分钟 → Redis 副本（15 分钟内直接用）→ GitHub；GitHub 失败用旧副本 */
  private async readJson<T>(path: string, force = false): Promise<T | null> {
    const now = Date.now();
    const m = QbankService.mem.get(path);
    if (!force && m && now - m.at < MEM_MS) return m.data;
    const rkey = `qbank:file:${path}`;
    let stale: Cached<T> | null = null;
    try {
      const raw = await this.redisService.get(rkey);
      stale = raw ? JSON.parse(raw) : null;
    } catch {
      stale = null;
    }
    if (!force && stale && now - stale.at < REFRESH_MS) {
      QbankService.mem.set(path, stale);
      return stale.data;
    }
    try {
      const data = JSON.parse(await this.ghRaw(path)) as T;
      const c = { at: now, data };
      QbankService.mem.set(path, c);
      await this.redisService
        .set(rkey, JSON.stringify(c))
        .catch(() => undefined);
      return data;
    } catch {
      if (stale) {
        QbankService.mem.set(path, { at: now, data: stale.data });
        return stale.data;
      }
      return null;
    }
  }

  async index(track: QbankTrack, force = false): Promise<QbankIndexEntry[]> {
    const idx = await this.readJson<{ papers: QbankIndexEntry[] }>(
      `qbank/${track}/_index.json`,
      force
    );
    return Array.isArray(idx?.papers) ? idx!.papers : [];
  }

  async paper(
    track: QbankTrack,
    slug: string,
    force = false
  ): Promise<QbankPaper | null> {
    const p = await this.readJson<QbankPaper>(
      `qbank/${track}/${slug}.json`,
      force
    );
    return validPaper(p) ? p : null;
  }

  async allPapers(track: QbankTrack, force = false): Promise<QbankPaper[]> {
    const idx = await this.index(track, force);
    const ps = await Promise.all(
      idx.map(e => this.paper(track, e.slug, force))
    );
    return ps.filter(Boolean) as QbankPaper[];
  }

  async question(
    track: QbankTrack,
    qid: string
  ): Promise<{ q: QbankQuestion; p: QbankPaper } | null> {
    const p = await this.paper(track, paperOf(qid));
    const q = p?.questions.find(x => x.id === qid);
    return q && p ? { q, p } : null;
  }

  // ---------------- 我的记录 ----------------

  private async attempts(uid: string, track: QbankTrack, qids?: string[]) {
    await this.ensureSchema();
    if (qids && !qids.length) return [];
    const rows = await this.q(
      `SELECT qid, paper, module, qtype, point, last_choice, last_correct, first_correct, attempts, wrong_active, last_at
       FROM qbank_attempt WHERE user_id = ? AND track = ?` +
        (qids ? ` AND qid IN (${qids.map(() => '?').join(',')})` : ''),
      [uid, track, ...(qids || [])]
    );
    return rows as any[];
  }

  async usedToday(uid: string): Promise<number> {
    await this.ensureSchema();
    const r = await this.q(
      'SELECT COUNT(*) c FROM qbank_attempt WHERE user_id = ? AND first_day = ?',
      [uid, beijingDate()]
    );
    return Number(r?.[0]?.c || 0);
  }

  async quota(uid: string | null) {
    if (!uid)
      return { login: false, member: false, used: 0, quota: QBANK_DAILY_FREE };
    const member = await this.entitlementService
      .isMember(uid)
      .catch(() => false);
    const used = await this.usedToday(uid).catch(() => 0);
    return {
      login: true,
      member,
      used,
      quota: member ? null : QBANK_DAILY_FREE,
    };
  }

  /** 题库目录：卷子、模块→题型→考点题量树、（登录时）我在每个考点的作答数与正确数 */
  async catalog(track: QbankTrack, uid: string | null) {
    const papers = await this.allPapers(track);
    const all = papers.flatMap(p => p.questions);
    const mine: Record<string, { done: number; correct: number }> = {};
    const paperDone: Record<string, number> = {};
    let wrong = 0;
    if (uid) {
      for (const r of await this.attempts(uid, track).catch(() => [])) {
        const k = `${r.module}/${r.qtype}/${r.point}`;
        const m = (mine[k] ||= { done: 0, correct: 0 });
        m.done++;
        if (Number(r.last_correct)) m.correct++;
        paperDone[r.paper] = (paperDone[r.paper] || 0) + 1;
        if (Number(r.wrong_active)) wrong++;
      }
    }
    return {
      total: all.length,
      tree: countTree(all),
      papers: papers.map(p => ({
        slug: p.slug,
        title: p.title,
        short: p.short,
        sourceLabel: p.sourceLabel,
        count: p.questions.length,
        done: paperDone[p.slug] || 0,
        modules: countTree(p.questions),
      })),
      mine: uid ? mine : null,
      wrong: uid ? wrong : null,
      quota: await this.quota(uid),
    };
  }

  /**
   * 取一组题。mode: order（按卷面顺序）| random（资料组为单位随机）| wrong（我的错题）| new（没做过的）。
   * 做过的题附上我的作答、答案与解析（看自己的记录不占额度）。
   */
  async pick(
    track: QbankTrack,
    uid: string | null,
    filter: PickFilter,
    mode: string,
    seed: number,
    limit: number
  ) {
    let qs: QbankQuestion[];
    let materials: Record<string, { text: string; figs: string[] }> = {};
    const papers = filter.paper
      ? ([await this.paper(track, filter.paper)].filter(
          Boolean
        ) as QbankPaper[])
      : await this.allPapers(track);
    for (const p of papers) materials = { ...materials, ...p.materials };
    qs = papers.flatMap(p => p.questions).filter(q => matches(q, filter));

    const mine = new Map<string, any>();
    if (uid)
      for (const r of await this.attempts(uid, track).catch(() => []))
        mine.set(r.qid, r);
    if (mode === 'wrong') {
      if (!uid) throw R.unauthorizedError('请先登录');
      qs = qs.filter(q => Number(mine.get(q.id)?.wrong_active));
    } else if (mode === 'new') {
      qs = qs.filter(q => !mine.has(q.id));
    }
    if (mode === 'random' || mode === 'new') qs = groupShuffle(qs, seed);
    const total = qs.length;
    // 顺序刷一本大题册（千题册上千题）时，一次只取 200 题：从第一道没做过的题接着往下取，
    // 否则做完前 200 题就再也翻不到后面。起点落在资料组中间时退回组首。
    if (mode === 'order' && uid && qs.length > QBANK_MAX_PICK) {
      let start = qs.findIndex(q => !mine.has(q.id));
      if (start < 0) start = 0;
      start = Math.min(start, qs.length - QBANK_MAX_PICK);
      while (
        start > 0 &&
        qs[start].material &&
        qs[start].material === qs[start - 1].material
      )
        start--;
      qs = qs.slice(start);
    }
    let end = Math.min(Math.max(limit || 20, 1), QBANK_MAX_PICK, qs.length);
    // 资料题一组不拆开：截断点落在一组资料中间时，把这组剩下的题带上
    while (
      end < qs.length &&
      qs[end].material &&
      qs[end].material === qs[end - 1].material
    )
      end++;
    qs = qs.slice(0, end);
    const usedMats = new Set(
      qs.map(q => q.material).filter(Boolean) as string[]
    );
    const paperMeta = new Map(papers.map(p => [p.slug, p]));
    const openIds = qs.filter(q => isOpen(q) && mine.has(q.id)).map(q => q.id);
    const openMine = uid ? await this.openRecords(uid, openIds) : new Map();
    const aiAnswers = await this.cachedAiAnswers(openIds);
    return {
      total,
      questions: qs.map(q => {
        const r = mine.get(q.id);
        const p = paperMeta.get(paperOf(q.id));
        const o = openMine.get(q.id);
        return {
          ...publicQuestion(q),
          paperTitle: p?.title || '',
          sourceLabel: p?.sourceLabel || '',
          mine: r
            ? {
                choice: r.last_choice,
                correct: !!Number(r.last_correct),
                wrong: !!Number(r.wrong_active),
                answer: q.answer,
                analysis: q.analysis,
                ...(o
                  ? {
                      open: {
                        text: o.text,
                        grade: o.grade,
                        reference: q.reference || null,
                        aiAnswer: aiAnswers.get(q.id) || null,
                      },
                    }
                  : {}),
              }
            : null,
        };
      }),
      materials: Object.fromEntries(
        [...usedMats].filter(k => materials[k]).map(k => [k, materials[k]])
      ),
      quota: await this.quota(uid),
    };
  }

  /** 作答：判题、记录、返回答案与解析。非会员每天 10 道新题，超了不判题（前端弹会员说明）。 */
  async answer(
    uid: string,
    track: QbankTrack,
    qid: string,
    choiceRaw: string,
    ms: number,
    mode: string
  ) {
    const hit = await this.question(track, qid);
    if (!hit) throw R.validateError('题目不存在');
    const { q } = hit;
    const choice = normChoice(choiceRaw);
    if (!choice || [...choice].some(c => !(c in q.options)))
      throw R.validateError('选项不对');
    await this.ensureSchema();
    const member = await this.entitlementService
      .isMember(uid)
      .catch(() => false);
    const prev = (await this.attempts(uid, track, [qid]))[0];
    const used = await this.usedToday(uid);
    const d = decideAnswer(member, used, !!prev);
    if (!d.allowed) {
      return {
        allowed: false,
        quota: { login: true, member, used: d.used, quota: d.quota },
      };
    }
    const correct = isCorrect(q, choice) ? 1 : 0;
    const now = new Date();
    if (prev) {
      // 错题本：答错进；在错题本里连续答对 2 次自动移出（attempts 只增）
      const streakOut =
        correct && Number(prev.wrong_active) && Number(prev.last_correct);
      await this.q(
        `UPDATE qbank_attempt SET last_choice = ?, last_correct = ?, attempts = attempts + 1, last_at = ?,
           wrong_active = ? WHERE user_id = ? AND qid = ?`,
        [
          choice,
          correct,
          now,
          correct ? (streakOut ? 0 : Number(prev.wrong_active)) : 1,
          uid,
          qid,
        ]
      );
    } else {
      await this.q(
        `INSERT INTO qbank_attempt (user_id, track, qid, paper, module, qtype, point, first_choice, first_correct,
           last_choice, last_correct, attempts, wrong_active, first_day, first_at, last_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE last_choice = VALUES(last_choice), last_correct = VALUES(last_correct),
           attempts = attempts + 1, last_at = VALUES(last_at)`,
        [
          uid,
          track,
          qid,
          paperOf(qid),
          q.module,
          q.type,
          q.point,
          choice,
          correct,
          choice,
          correct,
          correct ? 0 : 1,
          beijingDate(now),
          now,
          now,
        ]
      );
    }
    await this.q(
      'INSERT INTO qbank_log (user_id, track, qid, choice, correct, ms, is_new, member, mode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        uid,
        track,
        qid,
        choice,
        correct,
        Math.min(Math.max(Math.floor(ms) || 0, 0), 3600000),
        prev ? 0 : 1,
        member ? 1 : 0,
        String(mode || '').slice(0, 16),
      ]
    ).catch(() => undefined);
    const stat = await this.q(
      'SELECT COUNT(*) n, SUM(first_correct) c FROM qbank_attempt WHERE qid = ?',
      [qid]
    ).catch(() => []);
    return {
      allowed: true,
      correct: !!correct,
      answer: q.answer,
      analysis: q.analysis,
      /** 全站首答正确率（≥5 人作答才给，人少了没意义） */
      rate:
        Number(stat?.[0]?.n) >= 5
          ? Number(stat[0].c) / Number(stat[0].n)
          : null,
      quota: { login: true, member, used: d.used, quota: d.quota },
    };
  }

  // ---------------- 主观题 ----------------

  private async openRecords(uid: string, qids: string[]) {
    const out = new Map<string, { text: string; grade: OpenGrade }>();
    if (!qids.length) return out;
    const rows = await this.q(
      `SELECT qid, answer_text, result FROM qbank_open WHERE user_id = ? AND qid IN (${qids
        .map(() => '?')
        .join(',')})`,
      [uid, ...qids]
    ).catch(() => []);
    for (const r of rows as any[]) {
      try {
        out.set(r.qid, { text: r.answer_text, grade: JSON.parse(r.result) });
      } catch {
        /* 坏记录跳过 */
      }
    }
    return out;
  }

  private aiAnswerKey = (qid: string) => `qbank:aians:${qid}`;

  private async cachedAiAnswers(qids: string[]) {
    const out = new Map<string, string>();
    await Promise.all(
      qids.map(async id => {
        const v = await this.redisService
          .get(this.aiAnswerKey(id))
          .catch(() => null);
        if (v) out.set(id, v);
      })
    );
    return out;
  }

  private async callLlm(
    system: string,
    user: string,
    maxTokens: number,
    timeoutMs: number,
    uid: string,
    module: string,
    json: boolean
  ): Promise<string | null> {
    if (this.llm) return this.llm(system, user, maxTokens);
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.aiProxy
          .completeWith(system, user, { userId: uid, module, json, maxTokens })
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

  /** 没有标准答案的题：AI 推荐答案全站共用一份，第一次有人交卷时生成并缓存半年 */
  private async aiAnswerFor(
    q: QbankQuestion,
    material: string | null,
    uid: string
  ): Promise<string | null> {
    if (q.reference?.text?.trim()) return null;
    const key = this.aiAnswerKey(q.id);
    const cached = await this.redisService.get(key).catch(() => null);
    if (cached) return cached;
    const { system, user } = buildAiAnswerPrompt(q, material);
    const out = (
      await this.callLlm(system, user, 2500, 60000, uid, 'qbank_ai_answer', false)
    )?.trim();
    if (out)
      await this.redisService
        .set(key, out, 'EX', 180 * 86400)
        .catch(() => undefined);
    return out || null;
  }

  /**
   * 主观题交卷：AI 按标准答案（有的话）或通用维度打分，并附标准答案 / AI 推荐答案。
   * 额度：算一道新题（和选择题共用每天 10 道）；非会员另外每天只能 AI 打分 1 次（模型有成本）。
   * 打分失败不扣打分次数。
   */
  async gradeOpen(uid: string, track: QbankTrack, qid: string, raw: string) {
    const hit = await this.question(track, qid);
    if (!hit || !isOpen(hit.q)) throw R.validateError('题目不存在');
    const { q, p } = hit;
    const text = String(raw || '').trim();
    const n = countChars(text);
    if (n < OPEN_MIN_CHARS)
      throw R.validateError(`至少写 ${OPEN_MIN_CHARS} 个字再交`);
    if (n > openMaxChars(q))
      throw R.validateError(`答案太长了，控制在 ${openMaxChars(q)} 字以内`);
    await this.ensureSchema();
    const member = await this.entitlementService
      .isMember(uid)
      .catch(() => false);
    const prev = (await this.attempts(uid, track, [qid]))[0];
    const used = await this.usedToday(uid);
    const d = decideAnswer(member, used, !!prev);
    const quota = { login: true, member, used: d.used, quota: d.quota };
    if (!d.allowed) return { allowed: false, reason: 'quota', quota };
    const gradeKey = `qbank:grade:${uid}:${beijingDate()}`;
    if (!member) {
      const times = Number(await this.redisService.incr(gradeKey));
      if (times === 1)
        await this.redisService.expire(gradeKey, 2 * 86400).catch(() => 0);
      if (times > QBANK_FREE_GRADES)
        return {
          allowed: false,
          reason: 'grade',
          quota: { ...quota, used },
        };
    }
    const material = q.material ? p.materials?.[q.material]?.text || null : null;
    const { system, user } = buildGradePrompt(q, material, text);
    const [rawGrade, aiAnswer] = await Promise.all([
      this.callLlm(system, user, 1500, 45000, uid, 'qbank_grade', true),
      this.aiAnswerFor(q, material, uid).catch(() => null),
    ]);
    const grade = parseGrade(rawGrade, q);
    if (!grade) {
      if (!member) await this.redisService.decr(gradeKey).catch(() => 0);
      throw R.error('打分没成功，稍后再交一次（这次不算次数）');
    }
    const now = new Date();
    const correct = grade.score >= 60 ? 1 : 0;
    await this.q(
      `INSERT INTO qbank_open (user_id, track, qid, answer_text, score, result, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE answer_text = VALUES(answer_text), score = VALUES(score),
         result = VALUES(result), updated_at = VALUES(updated_at)`,
      [uid, track, qid, text, grade.score, JSON.stringify(grade), now]
    );
    // 主观题不进错题本（wrong_active = 0）；60 分及以上记作「做对」，计入刷题榜
    await this.q(
      `INSERT INTO qbank_attempt (user_id, track, qid, paper, module, qtype, point, first_choice, first_correct,
         last_choice, last_correct, attempts, wrong_active, first_day, first_at, last_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, 'OPEN', ?, 1, 0, ?, ?, ?)
       ON DUPLICATE KEY UPDATE last_correct = VALUES(last_correct), attempts = attempts + 1, last_at = VALUES(last_at)`,
      [uid, track, qid, paperOf(qid), q.module, q.type, q.point, correct, correct, beijingDate(now), now, now]
    );
    await this.q(
      'INSERT INTO qbank_log (user_id, track, qid, choice, correct, ms, is_new, member, mode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [uid, track, qid, 'OPEN', correct, 0, prev ? 0 : 1, member ? 1 : 0, 'open']
    ).catch(() => undefined);
    return {
      allowed: true,
      grade,
      reference: q.reference || null,
      aiAnswer,
      quota,
    };
  }

  async removeWrong(uid: string, track: QbankTrack, qid: string) {
    await this.ensureSchema();
    await this.q(
      'UPDATE qbank_attempt SET wrong_active = 0 WHERE user_id = ? AND track = ? AND qid = ?',
      [uid, track, qid]
    );
    return { removed: true };
  }

  // ---------------- 排行榜 ----------------

  /**
   * 刷题榜：按做对的题数（每题算最后一次作答），month = 本月作答过的题，all = 累计。
   * track 传 all 时两个赛道合计（总榜）。测试账号与内部账号不上榜。
   */
  async leaderboard(
    track: QbankTrack | 'all',
    period: 'month' | 'all',
    uid: string | null
  ) {
    await this.ensureSchema();
    const where: string[] = ['a.last_correct = 1'];
    const params: any[] = [];
    if (track !== 'all') {
      where.push('a.track = ?');
      params.push(track);
    }
    if (period === 'month') {
      where.push('a.last_at >= ?');
      params.push(beijingMonthStart());
    }
    const rows: Array<{ uid: string; cnt: string }> = await this.q(
      `SELECT a.user_id uid, COUNT(*) cnt, MAX(a.last_at) lastAt FROM qbank_attempt a
       WHERE ${where.join(
         ' AND '
       )} GROUP BY a.user_id ORDER BY cnt DESC, lastAt ASC LIMIT 120`,
      params
    );
    const ids = rows.map(r => String(r.uid));
    const users = ids.length
      ? await this.userModel.find({ where: { phoneNumber: In(ids) } })
      : [];
    const uMap = new Map(users.map(u => [u.phoneNumber, u]));
    const kept = rows
      .filter(
        r =>
          uMap.has(String(r.uid)) &&
          !isRankingExcluded(
            uMap.get(String(r.uid)),
            this.internalUserIds || []
          )
      )
      .slice(0, 100);
    const top10 = kept
      .slice(0, 10)
      .map(r => uMap.get(String(r.uid)))
      .filter(Boolean) as UserEntity[];
    const slugs = await this.publicProfileService
      .profileSlugs(top10)
      .catch(() => new Map<string, string>());
    const primary = await this.publicProfileService
      .primaryBadges(top10)
      .catch(() => new Map());
    const ranked = kept.map((r, i) => {
      const u = uMap.get(String(r.uid));
      const isMe = !!uid && String(r.uid) === uid;
      return {
        rank: i + 1,
        nickName: isMe
          ? displayNickName(u) || '我'
          : publicNickName(u?.nickName, u),
        avatar: u?.avatar || '',
        avatarSeed: avatarSeedOf(u),
        slug: slugs.get(String(r.uid)) || null,
        badge: primary.get(String(r.uid)) || null,
        count: Number(r.cnt),
        isMe,
      };
    });
    let me: { rank: number | null; count: number } | null = null;
    if (uid) {
      const mine = ranked.find(r => r.isMe);
      if (mine) me = { rank: mine.rank, count: mine.count };
      else {
        const my = await this.q(
          `SELECT COUNT(*) cnt FROM qbank_attempt a WHERE ${where.join(
            ' AND '
          )} AND a.user_id = ?`,
          [...params, uid]
        );
        me = { rank: null, count: Number(my?.[0]?.cnt || 0) };
      }
    }
    return {
      track,
      period,
      participants: ranked.length,
      top: ranked.slice(0, 10),
      me,
    };
  }

  // ---------------- 徽章 / 看板用的指标 ----------------

  /** 徽章判定用：累计做题数、做对数、做过题的天 */
  async badgeMetrics(uid: string) {
    try {
      await this.ensureSchema();
      const r = await this.q(
        'SELECT COUNT(*) n, SUM(last_correct) c, COUNT(DISTINCT first_day) d FROM qbank_attempt WHERE user_id = ?',
        [uid]
      );
      return {
        done: Number(r?.[0]?.n || 0),
        correct: Number(r?.[0]?.c || 0),
        days: Number(r?.[0]?.d || 0),
      };
    } catch {
      return { done: 0, correct: 0, days: 0 };
    }
  }

  /** 管理端看板：最近 N 天每天作答人数/题数、额度用尽人数、各赛道分布（排除内部账号） */
  async adminSummary(days: number) {
    await this.ensureSchema();
    const since = new Date(Date.now() - days * 86400000);
    const excl = (this.internalUserIds || []).filter(Boolean);
    const notIn = excl.length
      ? ` AND user_id NOT IN (${excl.map(() => '?').join(',')})`
      : '';
    const daily = await this.q(
      `SELECT DATE_FORMAT(CONVERT_TZ(created_at, '+00:00', '+08:00'), '%Y-%m-%d') day, track, COUNT(*) answers,
         COUNT(DISTINCT user_id) users, SUM(correct) correct, SUM(member) memberAnswers
       FROM qbank_log WHERE created_at >= ?${notIn} GROUP BY day, track ORDER BY day`,
      [since, ...excl]
    );
    const capped = await this.q(
      `SELECT first_day day, COUNT(*) users FROM (
         SELECT user_id, first_day, COUNT(*) n FROM qbank_attempt WHERE first_day >= ?${notIn}
         GROUP BY user_id, first_day HAVING n >= ?) t GROUP BY first_day ORDER BY first_day`,
      [beijingDate(since), ...excl, QBANK_DAILY_FREE]
    );
    const points = await this.q(
      `SELECT track, module, qtype, point, COUNT(*) n, SUM(first_correct) c FROM qbank_attempt
       WHERE first_at >= ?${notIn} GROUP BY track, module, qtype, point ORDER BY n DESC LIMIT 60`,
      [since, ...excl]
    );
    return { days, daily, capped, points };
  }
}
