import { Provide, Inject, Config } from '@midwayjs/core';
import { InjectEntityModel } from '@midwayjs/typeorm';
import { Repository } from 'typeorm';
import { RedisService } from '@midwayjs/redis';
import { UserEntity } from '../../entity/user';
import { EntitlementService } from '../entitlement';
import { NoticeService } from '../notice';
import { R } from '../../common/base.error.utils';
import { isRankingExcluded } from '../../common/leaderboard';
import { bjDay } from '../../common/publicProfile';
import { PRACTICE_MODULES, stateKey } from '../practice/state';
import {
  BADGES,
  BADGE_MAP,
  BADGE_SERIES,
  BadgeMetrics,
  EMPTY_METRICS,
  MAX_WORN,
  bjHour,
  longestRun,
  meets,
  newlyEarned,
  progressOf,
  publicBadge,
} from '../../common/badges';

/** 徽章插画整体换新的上线时刻（见 BadgeService.artReplayAt）；换新画的那次发布里填上 */
export const BADGE_ART_REPLAY_AT: Date | null = new Date('2026-12-02T11:30:00Z');

export interface UserBadgeRow {
  badgeId: string;
  awardedAt: Date;
  seenAt: Date | null;
  wornOrder: number | null;
}

/** 已获得徽章 → 前端用的形状 */
function earnedView(row: UserBadgeRow) {
  const def = BADGE_MAP.get(row.badgeId);
  if (!def) return null;
  return {
    ...publicBadge(def, true),
    awardedAt: new Date(row.awardedAt).toISOString(),
    worn: row.wornOrder ?? null,
  };
}

/**
 * 徽章发放（定义与判定规则见 common/badges.ts）。
 * user_badge 表用 CREATE TABLE IF NOT EXISTS 自建（主库 synchronize=false，补列逻辑不建表）。
 */
@Provide()
export class BadgeService {
  @Config('growthInternalUserIds')
  internalUserIds: string[];

  @InjectEntityModel(UserEntity)
  userModel: Repository<UserEntity>;

  @Inject()
  entitlementService: EntitlementService;

  @Inject()
  redisService: RedisService;

  @Inject()
  noticeService: NoticeService;

  private schemaReady: Promise<void> | null = null;

  private q(sql: string, params: any[] = []): Promise<any[]> {
    return this.userModel.manager.query(sql, params);
  }

  /** 查询失败（表不存在等）按 fallback 处理，一个指标坏了不拖垮整个判定 */
  private async safe<T>(p: () => Promise<T>, fallback: T): Promise<T> {
    try {
      return await p();
    } catch {
      return fallback;
    }
  }

  /**
   * 徽章换新插画时重放一次颁奖：在这个时刻之前拿到、也已经看过的徽章，再当「未看」返回一次，
   * 让用户用新画重新领一遍；看过后 seen_at 会晚于它，自然不再重放。null = 不重放。
   */
  artReplayAt: Date | null = BADGE_ART_REPLAY_AT;

  private needsReplay(r: UserBadgeRow): boolean {
    const at = this.artReplayAt;
    if (!at || !r.seenAt) return false;
    return new Date(r.awardedAt) < at && new Date(r.seenAt) < at;
  }

  ensureSchema(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = this.q(
        `CREATE TABLE IF NOT EXISTS user_badge (
          id INT AUTO_INCREMENT PRIMARY KEY,
          user_id VARCHAR(64) NOT NULL,
          badge_id VARCHAR(48) NOT NULL,
          awarded_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          seen_at DATETIME NULL,
          worn_order TINYINT NULL,
          UNIQUE KEY uk_user_badge (user_id, badge_id),
          KEY idx_user_badge_worn (user_id, worn_order)
        ) DEFAULT CHARSET=utf8mb4`
      )
        .then(() => undefined)
        .catch(e => {
          this.schemaReady = null;
          throw e;
        });
    }
    return this.schemaReady;
  }

  async owned(userId: string): Promise<UserBadgeRow[]> {
    await this.ensureSchema();
    const rows = await this.q(
      'SELECT badge_id, awarded_at, seen_at, worn_order FROM user_badge WHERE user_id = ? ORDER BY awarded_at ASC, id ASC',
      [userId]
    );
    return (rows || []).map((r: any) => ({
      badgeId: String(r.badge_id),
      awardedAt: r.awarded_at,
      seenAt: r.seen_at || null,
      wornOrder:
        r.worn_order === null || r.worn_order === undefined
          ? null
          : Number(r.worn_order),
    }));
  }

  /**
   * 会员信息：只认真付过钱的（会员订单 / Skill 会员订单 / 购买或后台发放的权益），注册送的试用不算。
   * since=第一次付费时间；active=现在仍是付费会员。
   */
  async membership(
    userId: string
  ): Promise<{ since: Date | null; active: boolean }> {
    const times: Date[] = [];
    const push = (v: any) => {
      const d = v ? new Date(v) : null;
      if (d && Number.isFinite(d.getTime())) times.push(d);
    };
    const [o, m, e] = await Promise.all([
      this.safe(
        () =>
          this.q(
            "SELECT MIN(COALESCE(payTime, createTime)) t FROM `order` WHERE userId = ? AND type = 'member' AND status = 'paid'",
            [userId]
          ),
        []
      ),
      this.safe(
        () =>
          this.q(
            "SELECT MIN(COALESCE(paid_at, created_at)) t FROM mcp_order WHERE user_id = ? AND status = 'paid' AND sku LIKE 'member\\_%'",
            [userId]
          ),
        []
      ),
      this.safe(
        () =>
          this.q(
            "SELECT MIN(startAt) t FROM member_entitlement WHERE userId = ? AND source IN ('purchase','admin_grant')",
            [userId]
          ),
        []
      ),
    ]);
    push(o?.[0]?.t);
    push(m?.[0]?.t);
    push(e?.[0]?.t);
    if (!times.length) return { since: null, active: false };
    const since = new Date(Math.min(...times.map(t => t.getTime())));
    const activePaid = await this.safe(
      () =>
        this.q(
          "SELECT 1 ok FROM member_entitlement WHERE userId = ? AND source <> 'trial' AND expireAt > NOW() LIMIT 1",
          [userId]
        ),
      []
    );
    const active =
      !!activePaid?.length ||
      (await this.safe(
        () => this.entitlementService.hasActiveSkillMembership(userId),
        false
      ));
    return { since, active };
  }

  /** 第一次来：注册时间和最早访问记录取较早者 */
  async firstVisit(user: UserEntity): Promise<Date | null> {
    const rows = await this.safe(
      () =>
        this.q('SELECT MIN(visitDate) d FROM visit_log WHERE userId = ?', [
          user.phoneNumber,
        ]),
      []
    );
    const cands: number[] = [];
    if (user.createTime) cands.push(new Date(user.createTime).getTime());
    const d = rows?.[0]?.d;
    if (d) {
      const t = Date.parse(`${String(d).slice(0, 10)}T00:00:00+08:00`);
      if (Number.isFinite(t)) cands.push(t);
    }
    return cands.length ? new Date(Math.min(...cands)) : null;
  }

  /** 学习榜（知识点 / 面经）和刷题榜（均为全部时间累计的总榜）里，这个人的最好名次；不在前 10 返回 0 */
  private async bestRank(userId: string): Promise<number> {
    const boards: Array<Array<{ uid: string }>> = [];
    for (const module of ['knowledge', 'interview']) {
      boards.push(
        await this.safe(
          () =>
            this.q(
              `SELECT v.fingerprint uid, COUNT(DISTINCT v.articleKey) cnt FROM article_view_log v
               INNER JOIN \`user\` u ON u.phoneNumber = v.fingerprint
               WHERE v.module = ? GROUP BY v.fingerprint ORDER BY cnt DESC LIMIT 30`,
              [module]
            ),
          []
        )
      );
    }
    boards.push(
      await this.safe(
        () =>
          this.q(
            `SELECT s.userId uid, COUNT(DISTINCT s.problemId) cnt, MAX(s.createTime) lastAt FROM algorithm_submission s
             INNER JOIN \`user\` u ON u.phoneNumber = s.userId
             WHERE s.type = 'submit' AND s.status = 'accepted'
             GROUP BY s.userId ORDER BY cnt DESC, lastAt ASC LIMIT 30`,
            []
          ),
        []
      )
    );
    const ids = [...new Set(boards.flat().map(r => String(r.uid)))];
    if (!ids.length) return 0;
    const users = await this.safe(
      () =>
        this.userModel
          .createQueryBuilder('u')
          .where('u.phoneNumber IN (:...ids)', { ids })
          .getMany(),
      [] as UserEntity[]
    );
    const uMap = new Map(users.map(u => [u.phoneNumber, u]));
    let best = 0;
    for (const rows of boards) {
      const kept = rows.filter(
        r =>
          !isRankingExcluded(
            uMap.get(String(r.uid)),
            this.internalUserIds || []
          )
      );
      const idx = kept.findIndex(r => String(r.uid) === userId);
      if (idx >= 0 && idx < 10 && (best === 0 || idx + 1 < best))
        best = idx + 1;
    }
    return best;
  }

  /** 某个模块的练一练记录：答过几篇、几篇全对、哪些天做过 */
  private async practiceStats(module: string, uid: string) {
    const out = { answered: 0, perfect: 0, days: [] as string[] };
    const raw = await this.safe(
      () => this.redisService.get(stateKey(module, uid)),
      null as any
    );
    if (!raw) return out;
    let state: any;
    try {
      state = JSON.parse(raw);
    } catch {
      return out;
    }
    for (const rec of Object.values(state?.practice || {}) as any[]) {
      const answers = Object.values(rec || {}) as any[];
      if (!answers.length) continue;
      out.answered++;
      if (answers.length >= 3 && answers.every(a => a?.correct)) out.perfect++;
      for (const a of answers)
        if (Number(a?.at) > 0) out.days.push(bjDay(Number(a.at)));
    }
    return out;
  }

  /** 这个人当前的全部指标（全部来自库里的真实行为数据） */
  async metrics(user: UserEntity, now = new Date()): Promise<BadgeMetrics> {
    const uid = user.phoneNumber;
    const m: BadgeMetrics = { ...EMPTY_METRICS, signedUp: 1 };
    const [
      byModule,
      viewDays,
      viewTimes,
      accepted,
      quizzes,
      mastered,
      projects,
      cohort,
      iris,
      invites,
      member,
      rank,
      qbank,
      qbankDays,
    ] = await Promise.all([
      this.safe(
        () =>
          this.q(
            'SELECT module, COUNT(DISTINCT articleKey) cnt FROM article_view_log WHERE fingerprint = ? GROUP BY module',
            [uid]
          ),
        []
      ),
      this.safe(
        () =>
          this.q(
            'SELECT DISTINCT viewDate d FROM article_view_log WHERE fingerprint = ?',
            [uid]
          ),
        []
      ),
      this.safe(
        () =>
          this.q(
            'SELECT createTime t FROM article_view_log WHERE fingerprint = ? ORDER BY id DESC LIMIT 5000',
            [uid]
          ),
        []
      ),
      this.safe(
        () =>
          this.q(
            `SELECT s.problemId pid, s.createTime t, p.difficulty diff FROM algorithm_submission s
               LEFT JOIN algorithm_problem p ON p.id = s.problemId
               WHERE s.userId = ? AND s.type = 'submit' AND s.status = 'accepted' LIMIT 20000`,
            [uid]
          ),
        []
      ),
      this.safe(
        () =>
          this.q(
            'SELECT correctCount c, totalCount n, createTime t FROM quiz_attempt WHERE userId = ? LIMIT 20000',
            [uid]
          ),
        []
      ),
      this.safe(
        () =>
          this.q(
            "SELECT COUNT(*) n FROM article_reading_state WHERE userId = ? AND mastery = 'mastered'",
            [uid]
          ),
        []
      ),
      this.safe(
        () =>
          this.q(
            "SELECT COUNT(*) n FROM mission_submission WHERE userId = ? AND status = 'passed'",
            [uid]
          ),
        []
      ),
      this.safe(
        () =>
          this.q(
            'SELECT COUNT(*) n FROM cohort_member WHERE userId = ? AND completion = 1',
            [uid]
          ),
        []
      ),
      this.safe(
        () =>
          this.q(
            "SELECT COUNT(*) n, COALESCE(SUM(messageCount),0) msgs FROM ai_conversation WHERE userId = ? AND status <> 'deleted' AND messageCount > 0",
            [uid]
          ),
        []
      ),
      this.safe(
        () =>
          this.q(
            "SELECT COUNT(*) n FROM referral WHERE inviter_id = ? AND status = 'rewarded'",
            [uid]
          ),
        []
      ),
      this.membership(uid),
      this.bestRank(uid),
      // 央国企 / 考公刷题（service/qbank 自建表；表还没建时按 0 算）
      this.safe(
        () =>
          this.q(
            'SELECT SUM(last_correct) c FROM qbank_attempt WHERE user_id = ?',
            [uid]
          ),
        []
      ),
      this.safe(
        () =>
          this.q(
            "SELECT DISTINCT DATE_FORMAT(CONVERT_TZ(created_at, '+00:00', '+08:00'), '%Y-%m-%d') d FROM qbank_log WHERE user_id = ?",
            [uid]
          ),
        []
      ),
    ]);
    const practice = await Promise.all(
      PRACTICE_MODULES.map(mod => this.practiceStats(mod, uid))
    );

    let modules = 0;
    for (const r of byModule) {
      const c = Number(r.cnt) || 0;
      m.articlesRead += c;
      if (r.module === 'interview') m.interviewRead += c;
      if (c > 0) modules++;
    }
    m.modulesRead = modules;

    const solved = new Set<number>();
    const hard = new Set<number>();
    const activeDays = new Set<string>(
      viewDays.map((r: any) => String(r.d).slice(0, 10))
    );
    for (const s of accepted) {
      solved.add(Number(s.pid));
      if (String(s.diff || '').toLowerCase() === 'hard')
        hard.add(Number(s.pid));
      if (s.t) activeDays.add(bjDay(s.t));
    }
    m.algoSolved = solved.size;
    m.hardSolved = hard.size;
    m.qbankCorrect = Number(qbank?.[0]?.c) || 0;
    for (const r of qbankDays)
      if (r.d) activeDays.add(String(r.d).slice(0, 10));

    m.quizzes = quizzes.length;
    m.quizPerfect = quizzes.filter(
      (x: any) => Number(x.n) > 0 && Number(x.c) >= Number(x.n)
    ).length;
    for (const x of quizzes) if (x.t) activeDays.add(bjDay(x.t));
    // 文章里的「练一练」存在 Redis（service/practice/state.ts）：一篇算一次，至少 3 题全对算满分
    for (const p of practice) {
      m.quizzes += p.answered;
      m.quizPerfect += p.perfect;
      for (const d of p.days) activeDays.add(d);
    }
    m.longestStreak = longestRun(activeDays);

    const night = new Set<string>();
    const early = new Set<string>();
    for (const r of viewTimes) {
      if (!r.t) continue;
      const h = bjHour(r.t);
      // 深夜跨零点：凌晨的算前一天的夜
      if (h >= 23) night.add(bjDay(r.t));
      else if (h < 4)
        night.add(bjDay(new Date(new Date(r.t).getTime() - 5 * 3600 * 1000)));
      else if (h >= 5 && h < 7) early.add(bjDay(r.t));
    }
    m.nightDays = night.size;
    m.earlyDays = early.size;

    m.mastered = Number(mastered?.[0]?.n) || 0;
    m.projectsPassed = Number(projects?.[0]?.n) || 0;
    m.cohortDone = Number(cohort?.[0]?.n) || 0;
    m.irisChats = Number(iris?.[0]?.n) || 0;
    m.irisMessages = Number(iris?.[0]?.msgs) || 0;
    m.invites = Number(invites?.[0]?.n) || 0;
    m.memberPaid = member.since ? 1 : 0;
    m.memberDays =
      member.since && member.active
        ? Math.floor((now.getTime() - member.since.getTime()) / 86400000) + 1
        : 0;
    m.bestRank = rank;
    m.accountDays = user.createTime
      ? Math.floor(
          (now.getTime() - new Date(user.createTime).getTime()) / 86400000
        )
      : 0;
    return m;
  }

  private async userOf(userId: string): Promise<UserEntity> {
    const user = await this.userModel.findOne({
      where: { phoneNumber: userId },
    });
    if (!user) throw R.error('用户不存在');
    return user;
  }

  /**
   * 判定并发放：达标但还没发的写入 user_badge（唯一键防重复），返回还没看过颁发动画的徽章。
   * 同一人 15 秒内重复调用只返回未读，不重算（前端每次关键动作都会调，避免打满数据库）。
   */
  async check(userId: string) {
    await this.ensureSchema();
    const throttleKey = `badge:check:${userId}`;
    const fresh = await this.safe(
      () => this.redisService.set(throttleKey, '1', 'EX', 15, 'NX'),
      'OK' as any
    );
    if (fresh) {
      const user = await this.userOf(userId);
      const [m, rows] = await Promise.all([
        this.metrics(user),
        this.owned(userId),
      ]);
      const add = newlyEarned(m, new Set(rows.map(r => r.badgeId)));
      for (const def of add) {
        const r: any = await this.q(
          'INSERT IGNORE INTO user_badge (user_id, badge_id) VALUES (?, ?)',
          [userId, def.id]
        );
        // 真新发的才进消息中心（并发重复调用时唯一键会让第二次 affectedRows=0）
        if (Number(r?.affectedRows ?? 1) > 0)
          await this.noticeService?.push({
            userId,
            kind: 'badge',
            groupKey: 'badge:new',
            text: def.name,
            link: '/profile?tab=badges',
          });
      }
    }
    const rows = await this.owned(userId);
    const unseen = rows
      .filter(r => !r.seenAt || this.needsReplay(r))
      .map(earnedView)
      .filter(Boolean);
    // 第一次判定（老用户回溯）会一次补发很多枚：标出来，前端合成一屏汇总
    return { unseen, total: rows.length };
  }

  async markSeen(userId: string, ids: string[]) {
    await this.ensureSchema();
    const list = (Array.isArray(ids) ? ids : [])
      .map(String)
      .filter(id => BADGE_MAP.has(id));
    if (!list.length) return { ok: true };
    await this.q(
      `UPDATE user_badge SET seen_at = NOW() WHERE user_id = ? AND (seen_at IS NULL OR seen_at < ?) AND badge_id IN (${list
        .map(() => '?')
        .join(',')})`,
      [userId, this.artReplayAt || new Date(0), ...list]
    );
    return { ok: true };
  }

  /** 佩戴：最多 3 枚、必须已获得，按传入顺序排；传空数组即全部摘下 */
  async wear(userId: string, ids: string[]) {
    await this.ensureSchema();
    const want = [...new Set((Array.isArray(ids) ? ids : []).map(String))];
    if (want.length > MAX_WORN) throw R.error(`最多佩戴 ${MAX_WORN} 枚`);
    const owned = new Set((await this.owned(userId)).map(r => r.badgeId));
    const missing = want.filter(id => !owned.has(id));
    if (missing.length) throw R.error('只能佩戴已经获得的徽章');
    await this.q('UPDATE user_badge SET worn_order = NULL WHERE user_id = ?', [
      userId,
    ]);
    for (let i = 0; i < want.length; i++) {
      await this.q(
        'UPDATE user_badge SET worn_order = ? WHERE user_id = ? AND badge_id = ?',
        [i + 1, userId, want[i]]
      );
    }
    return { worn: want };
  }

  /** 本人的徽章墙：全部定义 + 进度 + 获得时间 + 佩戴 */
  async mine(userId: string) {
    const user = await this.userOf(userId);
    const [m, rows] = await Promise.all([
      this.metrics(user),
      this.owned(userId),
    ]);
    const got = new Map(rows.map(r => [r.badgeId, r]));
    const badges = BADGES.map(def => {
      const row = got.get(def.id);
      const earned = !!row;
      const p = progressOf(def, m);
      return {
        ...publicBadge(def, earned),
        earned,
        // 已经拿到的显示满进度（门槛以后调高也不影响）
        progress: earned
          ? { current: p.target, target: p.target }
          : def.hidden
          ? null
          : p,
        awardedAt: row ? new Date(row.awardedAt).toISOString() : null,
        worn: row?.wornOrder ?? null,
        // 没拿到但已达标（还没跑过判定）也算「可以领」
        ready: !earned && meets(def, m),
      };
    });
    return {
      series: BADGE_SERIES,
      badges,
      earnedCount: rows.length,
      total: BADGES.length,
      maxWorn: MAX_WORN,
    };
  }

  /** 公开主页：已获得的（含隐藏的），佩戴的排前面 */
  async publicEarned(userId: string) {
    const rows = await this.safe(
      () => this.owned(userId),
      [] as UserBadgeRow[]
    );
    const list = rows.map(earnedView).filter(Boolean) as any[];
    const worn = list.filter(b => b.worn).sort((a, b) => a.worn - b.worn);
    return { worn, earned: list, total: BADGES.length };
  }

  /** 排行榜：一批人的主徽章（佩戴第 1 枚） */
  async primaryBadges(
    userIds: string[]
  ): Promise<Map<string, ReturnType<typeof publicBadge>>> {
    const out = new Map<string, ReturnType<typeof publicBadge>>();
    const ids = [...new Set(userIds.filter(Boolean))];
    if (!ids.length) return out;
    const rows = await this.safe(async () => {
      await this.ensureSchema();
      return this.q(
        `SELECT user_id, badge_id FROM user_badge WHERE worn_order = 1 AND user_id IN (${ids
          .map(() => '?')
          .join(',')})`,
        ids
      );
    }, [] as any[]);
    for (const r of rows) {
      const def = BADGE_MAP.get(String(r.badge_id));
      if (def) out.set(String(r.user_id), publicBadge(def, true));
    }
    return out;
  }
}
