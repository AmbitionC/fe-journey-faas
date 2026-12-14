import type { QueryFn } from '../../mcp/store';
import {
  LIMITS,
  Mood,
  ReactionType,
  RecWhy,
  ReplyMode,
  Risk,
  ViewerState,
  aliasFor,
  ADMIN_FACE,
  Face,
  pseudoFace,
  fieldOf,
  LEGACY_MOODS,
  isMood,
  rankFeed,
  reactionsFor,
  recommendFeed,
  seedRamp,
} from './rules';
import type { SeedNote } from './seedData';

/**
 * 校招树洞的存储层（主库 fe-journey，八张表由本模块唯一拥有，建表幂等）。
 *
 * - 不依赖框架：构造时给一个执行 SQL 的函数即可，单测对着真 MySQL 跑。
 * - 时间一律用库里的 NOW() 比较、用 UNIX_TIMESTAMP 读出，不受函数实例时区影响。
 * - user_id 是登录账号（手机号），只在库里：任何对外的视图都不带 user_id，也不带「是不是初始内容」。
 * - 回应数、评论数不存计数列，按页现算（量小，且初始内容的评论带未来时间、到点才出现）。
 */

export interface NoteRow {
  id: number;
  user_id: string;
  alias: string;
  mood: Mood;
  /** 自己写的状态（mood = custom 时才有） */
  mood_text: string | null;
  content: string;
  reply_mode: ReplyMode;
  visibility: 'public' | 'private';
  status: 'approved' | 'pending' | 'rejected' | 'removed' | 'hidden';
  risk: Risk;
  risk_note: string | null;
  tag: string | null;
  question_id: string | null;
  parent_id: number | null;
  want_iris: number;
  iris_reply: string | null;
  iris_ts: number | null;
  feel: string | null;
  comforted: number;
  is_seed: number;
  seed_reacts: string | null;
  ts: number;
  age_min: number;
}

export interface NoteView {
  id: number;
  /** 对外显示的名字：真实用户是账号昵称，初始纸条是化名 */
  alias: string;
  avatar: string;
  avatarSeed: string;
  mood: Mood;
  /** 自己写的状态，只有 mood = custom 时有 */
  moodText: string | null;
  content: string;
  replyMode: ReplyMode;
  tag: string | null;
  /** 发布时间（秒）。前端只显示「刚刚 / 今天 / 这几天」这种模糊时间 */
  time: number;
  reactionTypes: ReactionType[];
  reactions: Partial<Record<ReactionType, number>>;
  myReactions: ReactionType[];
  commentCount: number;
  followupCount: number;
  hasIris: boolean;
  comforted: boolean;
  mine: boolean;
  /** 按状态排的时候这张为什么排在前面（和你同一步 / 同方向 / 后来有转机 / 还没人回应） */
  why?: RecWhy;
  /** 只有本人能看到自己纸条的状态 */
  status?: NoteRow['status'];
  visibility?: NoteRow['visibility'];
  feel?: string | null;
}

export interface CommentView {
  id: number;
  alias: string;
  avatar: string;
  avatarSeed: string;
  content: string;
  time: number;
  isOwner: boolean;
  isAdmin: boolean;
  mine: boolean;
  status?: string;
}

const NOTE_COLS = `id, user_id, alias, mood, mood_text, content, reply_mode, visibility, status, risk, risk_note, tag, question_id,
  parent_id, want_iris, iris_reply, UNIX_TIMESTAMP(iris_at) AS iris_ts, feel, comforted, is_seed, seed_reacts,
  UNIX_TIMESTAMP(publish_at) AS ts, TIMESTAMPDIFF(MINUTE, publish_at, NOW()) AS age_min`;

/** 对所有人可见的纸条 */
const PUBLIC_WHERE =
  "status = 'approved' AND visibility = 'public' AND publish_at <= NOW()";

const num = (v: unknown) => Number(v) || 0;
const marks = (n: number) => Array(n).fill('?').join(',');

/** 从进来到说完：每一步对应的埋点事件 */
export const FUNNEL_STEPS: [string, string][] = [
  ['treehole_view', '来过树洞'],
  ['treehole_checkin', '点了心情'],
  ['treehole_compose_open', '打开写纸条'],
  ['treehole_compose_write', '开始写'],
  ['treehole_compose_next', '写完进入最后一步'],
  ['treehole_compose_done', '发出、留给自己或撕掉'],
  ['treehole_feel', '说了写完的感受'],
];

export interface AdminStats {
  days: number;
  daily: {
    day: string;
    visitors: number;
    notes: number;
    vents: number;
    reactions: number;
    comments: number;
    checkins: number;
  }[];
  /** 写完去了哪：public 放进树洞 / private 只留给自己 / tear 撕掉 */
  dest: Record<string, number>;
  replyModes: Record<string, number>;
  moods: Record<string, { notes: number; checkins: number; vents: number }>;
  /** 写完的感受，按去向分：选了感受的人数和其中「轻了一点」的 */
  feels: Record<string, { total: number; lighter: number }>;
  iris: { letters: number; talkTurns: number; talkUsers: number };
  /** 行为埋点查到了没有（event_log） */
  eventsReady: boolean;
  visitors: number;
  /** 这段时间里来过两天以上的人 */
  returning: number;
  funnel: { event: string; label: string; users: number }[];
  events: { event: string; count: number; users: number }[];
  tabs: Record<string, number>;
  opensByWhy: Record<string, number>;
  gates: Record<string, number>;
}

export class TreeholeStore {
  private schemaReady: Promise<void> | null = null;

  /**
   * 账号 → 昵称和头像，由 TreeholeService 挂上（查 user 表）；单测里不挂，真实用户也退回化名。
   * 查不到的账号同样退回化名，不让页面上出现空名字。
   */
  people: ((ids: string[]) => Promise<Map<string, Face>>) | null = null;

  /** 给一批行定署名：初始内容用化名，真实用户用账号身份 */
  private async faces(
    rows: { user_id: string; alias: string; is_seed?: number | boolean }[]
  ): Promise<Face[]> {
    const ids = Array.from(
      new Set(rows.filter(r => !r.is_seed).map(r => String(r.user_id)))
    ).filter(Boolean);
    let known = new Map<string, Face>();
    if (ids.length && this.people) {
      try {
        known = await this.people(ids);
      } catch {
        known = new Map();
      }
    }
    return rows.map(r =>
      (!r.is_seed && known.get(String(r.user_id))) || pseudoFace(r.alias)
    );
  }

  /** 每条通知同时转给全站消息中心（铃铛）；由 TreeholeService 挂上，单测里不挂 */
  onNotify:
    | ((
        userId: string,
        kind: string,
        noteId: number,
        text: string,
        excerpt: string
      ) => Promise<void>)
    | null = null;

  constructor(private q: QueryFn) {}

  ensureSchema(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = (async () => {
        await this.q(`CREATE TABLE IF NOT EXISTS treehole_note (
          id BIGINT AUTO_INCREMENT PRIMARY KEY,
          user_id VARCHAR(64) NOT NULL,
          alias VARCHAR(32) NOT NULL,
          mood VARCHAR(16) NOT NULL,
          content TEXT NOT NULL,
          raw_content TEXT NULL,
          reply_mode VARCHAR(12) NOT NULL DEFAULT 'hug',
          visibility VARCHAR(10) NOT NULL DEFAULT 'public',
          status VARCHAR(12) NOT NULL DEFAULT 'approved',
          risk VARCHAR(16) NOT NULL DEFAULT 'none',
          risk_note VARCHAR(255) NULL,
          tag VARCHAR(32) NULL,
          question_id VARCHAR(16) NULL,
          parent_id BIGINT NULL,
          want_iris TINYINT NOT NULL DEFAULT 1,
          iris_reply TEXT NULL,
          iris_at DATETIME NULL,
          feel VARCHAR(10) NULL,
          comforted TINYINT NOT NULL DEFAULT 0,
          is_seed TINYINT NOT NULL DEFAULT 0,
          seed_key VARCHAR(40) NULL,
          seed_reacts VARCHAR(255) NULL,
          publish_at DATETIME NOT NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE KEY uk_th_note_seed (seed_key),
          KEY idx_th_note_feed (status, visibility, publish_at),
          KEY idx_th_note_user (user_id, created_at),
          KEY idx_th_note_parent (parent_id)
        ) DEFAULT CHARSET=utf8mb4`);
        await this.q(`CREATE TABLE IF NOT EXISTS treehole_reaction (
          id BIGINT AUTO_INCREMENT PRIMARY KEY,
          note_id BIGINT NOT NULL,
          user_id VARCHAR(64) NOT NULL,
          type VARCHAR(12) NOT NULL,
          phrase VARCHAR(64) NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE KEY uk_th_react (note_id, user_id, type),
          KEY idx_th_react_user (user_id, created_at)
        ) DEFAULT CHARSET=utf8mb4`);
        await this.q(`CREATE TABLE IF NOT EXISTS treehole_comment (
          id BIGINT AUTO_INCREMENT PRIMARY KEY,
          note_id BIGINT NOT NULL,
          user_id VARCHAR(64) NOT NULL,
          alias VARCHAR(32) NOT NULL,
          content VARCHAR(1000) NOT NULL,
          raw_content VARCHAR(1000) NULL,
          status VARCHAR(12) NOT NULL DEFAULT 'approved',
          risk VARCHAR(16) NOT NULL DEFAULT 'none',
          risk_note VARCHAR(255) NULL,
          is_owner TINYINT NOT NULL DEFAULT 0,
          is_admin TINYINT NOT NULL DEFAULT 0,
          is_seed TINYINT NOT NULL DEFAULT 0,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          KEY idx_th_comment_note (note_id, status, created_at),
          KEY idx_th_comment_user (user_id, created_at)
        ) DEFAULT CHARSET=utf8mb4`);
        await this.q(`CREATE TABLE IF NOT EXISTS treehole_checkin (
          id BIGINT AUTO_INCREMENT PRIMARY KEY,
          user_id VARCHAR(64) NOT NULL,
          day CHAR(10) NOT NULL,
          mood VARCHAR(16) NOT NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE KEY uk_th_checkin (user_id, day),
          KEY idx_th_checkin_day (day)
        ) DEFAULT CHARSET=utf8mb4`);
        await this.q(`CREATE TABLE IF NOT EXISTS treehole_report (
          id BIGINT AUTO_INCREMENT PRIMARY KEY,
          target_type VARCHAR(10) NOT NULL,
          target_id BIGINT NOT NULL,
          user_id VARCHAR(64) NOT NULL,
          reason VARCHAR(200) NOT NULL DEFAULT '',
          handled TINYINT NOT NULL DEFAULT 0,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE KEY uk_th_report (target_type, target_id, user_id)
        ) DEFAULT CHARSET=utf8mb4`);
        await this.q(`CREATE TABLE IF NOT EXISTS treehole_notice (
          id BIGINT AUTO_INCREMENT PRIMARY KEY,
          user_id VARCHAR(64) NOT NULL,
          kind VARCHAR(16) NOT NULL,
          note_id BIGINT NOT NULL,
          cnt INT NOT NULL DEFAULT 1,
          text VARCHAR(200) NOT NULL DEFAULT '',
          read_at DATETIME NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          KEY idx_th_notice_user (user_id, read_at, updated_at)
        ) DEFAULT CHARSET=utf8mb4`);
        // 洞主和 Iris 接着聊的对话（只有洞主本人看得到）
        await this.q(`CREATE TABLE IF NOT EXISTS treehole_talk (
          id BIGINT AUTO_INCREMENT PRIMARY KEY,
          note_id BIGINT NOT NULL,
          user_id VARCHAR(64) NOT NULL,
          role VARCHAR(8) NOT NULL,
          content TEXT NOT NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          KEY idx_th_talk_note (note_id, id),
          KEY idx_th_talk_user (user_id, created_at)
        ) DEFAULT CHARSET=utf8mb4`);
        // 撕掉的纸条不存正文，只记一笔（心情、字数、写完的感受），用来算排解率
        await this.q(`CREATE TABLE IF NOT EXISTS treehole_vent (
          id BIGINT AUTO_INCREMENT PRIMARY KEY,
          user_id VARCHAR(64) NULL,
          mood VARCHAR(16) NOT NULL DEFAULT '',
          length INT NOT NULL DEFAULT 0,
          feel VARCHAR(10) NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        ) DEFAULT CHARSET=utf8mb4`);
        await this.migrateMoods();
      })().then(
        () => undefined,
        e => {
          this.schemaReady = null;
          throw e;
        }
      );
    }
    return this.schemaReady;
  }

  /**
   * 2026-12 状态改版：加上「自己写的状态」那一列，把库里旧的八种心情换成现在的状态。
   * 每次冷启动都会走到这里，所以每一步都要能重复执行。
   */
  private async migrateMoods(): Promise<void> {
    for (const table of ['treehole_note', 'treehole_checkin']) {
      const cols = (await this.q(
        `SHOW COLUMNS FROM ${table} LIKE 'mood_text'`
      )) as any[];
      if (!cols.length)
        await this.q(
          `ALTER TABLE ${table} ADD COLUMN mood_text VARCHAR(32) NULL AFTER mood`
        );
    }
    for (const [old, next] of Object.entries(LEGACY_MOODS)) {
      for (const table of ['treehole_note', 'treehole_checkin'])
        await this.q(
          `UPDATE ${table} SET mood = ?, mood_text = ? WHERE mood = ?`,
          [next.mood, next.text || null, old]
        );
      await this.q('UPDATE treehole_vent SET mood = ? WHERE mood = ?', [
        next.mood,
        old,
      ]);
    }
  }

  // ---------- 初始内容 ----------

  /**
   * 幂等写入初始内容：按 seed_key 判重，只补库里没有的。时间以写入那一刻为基准，
   * offsetMin 为负是「过去」，为正是之后才到点出现的（墙不会停更）。返回本次新写入的张数。
   *
   * 换了一批初始内容时（key 不在这一版里的），旧的那些撤掉；但有真人回应或评论过的留着，
   * 不让别人点过、回过的纸条凭空消失。例外：正文和这一版某一张一模一样的旧纸条也撤
   * （那是两批 key 撞上时被换过正文的，留着就是墙上两张一样的，评论还对不上）。
   */
  async seedMissing(seeds: SeedNote[]): Promise<number> {
    await this.ensureSchema();
    const rows = (await this.q(
      'SELECT id, seed_key, content, parent_id, status FROM treehole_note WHERE is_seed = 1'
    )) as any[];
    // 管理后台把初始内容整体下架之后，新补进来的也保持下架
    const shown = rows.filter(r => String(r.status) !== 'removed');
    const allHidden =
      shown.length > 0 && shown.every(r => String(r.status) === 'hidden');
    const keep = new Set<string>();
    for (const s of seeds) {
      keep.add(s.key);
      if (s.followup) keep.add(`${s.key}:f`);
    }
    const stale = rows
      .filter(r => !r.parent_id && !keep.has(String(r.seed_key)))
      .map(r => num(r.id));
    const retired = new Set<number>();
    if (stale.length) {
      const touched = new Set<number>(
        (
          (await this.q(
            `SELECT note_id FROM treehole_reaction WHERE note_id IN (${marks(
              stale.length
            )})
             UNION SELECT note_id FROM treehole_comment WHERE is_seed = 0 AND note_id IN (${marks(
               stale.length
             )})`,
            [...stale, ...stale]
          )) as any[]
        ).map(r => num(r.note_id))
      );
      const gone = stale.filter(id => !touched.has(id));
      // 留下来的里面，正文和这一版撞了的：从墙上拿掉（库里留痕，真人的回应还在）
      const current = new Set(seeds.map(x => x.content));
      const dup = rows
        .filter(
          r =>
            touched.has(num(r.id)) &&
            String(r.status) !== 'removed' &&
            current.has(String(r.content))
        )
        .map(r => num(r.id));
      if (dup.length)
        await this.q(
          `UPDATE treehole_note SET status = 'removed' WHERE is_seed = 1 AND (id IN (${marks(
            dup.length
          )}) OR parent_id IN (${marks(dup.length)}))`,
          [...dup, ...dup]
        );
      if (gone.length) {
        await this.q(
          `DELETE FROM treehole_comment WHERE is_seed = 1 AND note_id IN (${marks(
            gone.length
          )})`,
          gone
        );
        await this.q(
          `DELETE FROM treehole_note WHERE is_seed = 1 AND (id IN (${marks(
            gone.length
          )}) OR parent_id IN (${marks(gone.length)}))`,
          [...gone, ...gone]
        );
        gone.forEach(id => retired.add(id));
      }
    }
    const existing = new Map<string, { id: number; content: string }>(
      rows
        .filter(r => !retired.has(num(r.id)) && !retired.has(num(r.parent_id)))
        .map(r => [
          String(r.seed_key),
          { id: num(r.id), content: String(r.content) },
        ])
    );
    const have = new Set(existing.keys());
    // 文案改过的（比如去掉段末句号）同步到已经写进库的那一份，状态和时间都不动
    const wanted = new Map<string, string>();
    for (const s of seeds) {
      wanted.set(s.key, s.content);
      if (s.followup) wanted.set(`${s.key}:f`, s.followup.text);
    }
    let synced = 0;
    for (const [key, row] of existing) {
      const text = wanted.get(key);
      if (text === undefined || text === row.content) continue;
      await this.q(
        'UPDATE treehole_note SET content = ? WHERE id = ? AND is_seed = 1',
        [text, row.id]
      );
      synced++;
    }
    if (synced) {
      await this.q(
        "UPDATE treehole_comment SET content = TRIM(TRAILING '。' FROM content) WHERE is_seed = 1 AND content LIKE '%。'"
      );
    }
    let added = 0;
    for (const s of seeds) {
      if (have.has(s.key)) continue;
      const r = await this.q(
        `INSERT IGNORE INTO treehole_note
          (user_id, alias, mood, mood_text, content, reply_mode, tag, want_iris, iris_reply, iris_at,
           is_seed, seed_key, seed_reacts, publish_at, created_at)
         VALUES ('seed', ?, ?, ?, ?, ?, ?, ?, ?, ${
           s.iris ? 'DATE_ADD(NOW(), INTERVAL ? MINUTE)' : 'NULL'
         },
           1, ?, ?, DATE_ADD(NOW(), INTERVAL ? MINUTE), DATE_ADD(NOW(), INTERVAL ? MINUTE))`,
        [
          aliasFor(`seed:${s.key}`),
          s.mood,
          s.mood === 'custom' ? s.moodText || null : null,
          s.content,
          s.mode,
          s.tag || null,
          s.iris ? 1 : 0,
          s.iris || null,
          ...(s.iris ? [s.offsetMin + 1] : []),
          s.key,
          JSON.stringify(s.reacts || {}),
          s.offsetMin,
          s.offsetMin,
        ]
      );
      const noteId = num(r?.insertId);
      if (!noteId) continue;
      added++;
      const comments = s.comments || [];
      for (let i = 0; i < comments.length; i++) {
        const c = comments[i];
        await this.q(
          `INSERT INTO treehole_comment (note_id, user_id, alias, content, is_owner, is_seed, created_at)
           VALUES (?, 'seed', ?, ?, ?, 1, DATE_ADD(NOW(), INTERVAL ? MINUTE))`,
          [
            noteId,
            c.owner ? '洞主' : aliasFor(`seed:${s.key}:c${i}`),
            c.text,
            c.owner ? 1 : 0,
            s.offsetMin + c.afterMin,
          ]
        );
      }
      if (s.followup) {
        await this.q(
          `INSERT INTO treehole_note
            (user_id, alias, mood, content, reply_mode, parent_id, want_iris, is_seed, seed_key, publish_at, created_at)
           VALUES ('seed', ?, ?, ?, 'quiet', ?, 0, 1, ?, DATE_ADD(NOW(), INTERVAL ? MINUTE), DATE_ADD(NOW(), INTERVAL ? MINUTE))`,
          [
            aliasFor(`seed:${s.key}`),
            s.mood,
            s.followup.text,
            noteId,
            `${s.key}:f`,
            s.offsetMin + s.followup.afterMin,
            s.offsetMin + s.followup.afterMin,
          ]
        );
      }
    }
    if (allHidden && added) await this.setSeedsHidden(true);
    return added;
  }

  /** 一键下架 / 恢复全部初始内容（审核台的开关）。 */
  async setSeedsHidden(hidden: boolean): Promise<number> {
    await this.ensureSchema();
    const r = await this.q(
      hidden
        ? "UPDATE treehole_note SET status = 'hidden' WHERE is_seed = 1 AND status = 'approved'"
        : "UPDATE treehole_note SET status = 'approved' WHERE is_seed = 1 AND status = 'hidden'"
    );
    await this.q(
      'UPDATE treehole_comment SET status = ? WHERE is_seed = 1 AND status = ?',
      hidden ? ['hidden', 'approved'] : ['approved', 'hidden']
    );
    return num(r?.affectedRows);
  }

  // ---------- 签到 ----------

  async checkin(
    userId: string,
    day: string,
    mood: Mood,
    text: string | null = null
  ): Promise<void> {
    await this.ensureSchema();
    await this.q(
      'INSERT INTO treehole_checkin (user_id, day, mood, mood_text) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE mood = VALUES(mood), mood_text = VALUES(mood_text)',
      [userId, day, mood, mood === 'custom' ? text : null]
    );
  }

  /**
   * 这个人选的状态：今天选过就是今天的；今天还没选，带上两周内最近一次选的，
   * 页面用它问一句「还在这一步吗」。
   */
  async myStage(
    userId: string,
    today: string
  ): Promise<{ mood: Mood; text: string | null; today: boolean } | null> {
    await this.ensureSchema();
    const rows = (await this.q(
      'SELECT mood, mood_text, day FROM treehole_checkin WHERE user_id = ? AND created_at >= DATE_SUB(NOW(), INTERVAL 14 DAY) ORDER BY day DESC LIMIT 1',
      [userId]
    )) as any[];
    const r = rows[0];
    if (!r || !isMood(r.mood)) return null;
    return {
      mood: r.mood,
      text: r.mood === 'custom' ? r.mood_text || null : null,
      today: String(r.day) === today,
    };
  }

  /** 最近 7 天每种心情出现了多少次（墙上的纸条 + 签到 + 撕掉的）。 */
  async moodStats(): Promise<Record<string, number>> {
    await this.ensureSchema();
    const out: Record<string, number> = {};
    const add = (rows: any[]) =>
      rows.forEach(r => (out[r.mood] = (out[r.mood] || 0) + num(r.n)));
    add(
      (await this.q(
        `SELECT mood, COUNT(*) n FROM treehole_note
         WHERE ${PUBLIC_WHERE} AND parent_id IS NULL AND publish_at >= DATE_SUB(NOW(), INTERVAL 7 DAY) GROUP BY mood`
      )) as any[]
    );
    add(
      (await this.q(
        'SELECT mood, COUNT(*) n FROM treehole_checkin WHERE created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY) GROUP BY mood'
      )) as any[]
    );
    add(
      (await this.q(
        "SELECT mood, COUNT(*) n FROM treehole_vent WHERE mood <> '' AND created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY) GROUP BY mood"
      )) as any[]
    );
    return out;
  }

  // ---------- 纸条 ----------

  async countRecent(
    table: 'treehole_note' | 'treehole_comment',
    userId: string,
    hours = 24
  ): Promise<number> {
    await this.ensureSchema();
    const rows = (await this.q(
      `SELECT COUNT(*) n FROM ${table} WHERE user_id = ? AND created_at >= DATE_SUB(NOW(), INTERVAL ? HOUR)`,
      [userId, hours]
    )) as any[];
    return num(rows[0]?.n);
  }

  async createNote(p: {
    userId: string;
    alias: string;
    mood: Mood;
    moodText?: string | null;
    content: string;
    rawContent: string;
    replyMode: ReplyMode;
    visibility: 'public' | 'private';
    status: 'approved' | 'pending';
    risk: Risk;
    riskNote?: string;
    tag?: string | null;
    parentId?: number | null;
    wantIris: boolean;
  }): Promise<number> {
    await this.ensureSchema();
    const r = await this.q(
      `INSERT INTO treehole_note
        (user_id, alias, mood, mood_text, content, raw_content, reply_mode, visibility, status, risk, risk_note, tag,
         parent_id, want_iris, publish_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
      [
        p.userId,
        p.alias,
        p.mood,
        p.mood === 'custom' ? p.moodText || null : null,
        p.content,
        p.rawContent === p.content ? null : p.rawContent,
        p.replyMode,
        p.visibility,
        p.status,
        p.risk,
        p.riskNote ? p.riskNote.slice(0, 255) : null,
        p.tag || null,
        p.parentId || null,
        p.wantIris ? 1 : 0,
      ]
    );
    return num(r?.insertId);
  }

  async noteRow(id: number): Promise<NoteRow | null> {
    await this.ensureSchema();
    const rows = (await this.q(
      `SELECT ${NOTE_COLS} FROM treehole_note WHERE id = ? LIMIT 1`,
      [id]
    )) as NoteRow[];
    return rows[0] || null;
  }

  private async reactionCounts(
    ids: number[]
  ): Promise<Map<number, Record<string, number>>> {
    const m = new Map<number, Record<string, number>>();
    if (!ids.length) return m;
    const rows = (await this.q(
      `SELECT note_id, type, COUNT(*) n FROM treehole_reaction WHERE note_id IN (${marks(
        ids.length
      )}) GROUP BY note_id, type`,
      ids
    )) as any[];
    for (const r of rows) {
      const k = num(r.note_id);
      if (!m.has(k)) m.set(k, {});
      m.get(k)![r.type] = num(r.n);
    }
    return m;
  }

  private async commentCounts(
    ids: number[],
    realOnly = false
  ): Promise<Map<number, number>> {
    const m = new Map<number, number>();
    if (!ids.length) return m;
    const rows = (await this.q(
      `SELECT note_id, COUNT(*) n FROM treehole_comment
       WHERE note_id IN (${marks(
         ids.length
       )}) AND status = 'approved' AND created_at <= NOW() ${
        realOnly ? 'AND is_seed = 0' : ''
      }
       GROUP BY note_id`,
      ids
    )) as any[];
    rows.forEach(r => m.set(num(r.note_id), num(r.n)));
    return m;
  }

  private async followupCounts(ids: number[]): Promise<Map<number, number>> {
    const m = new Map<number, number>();
    if (!ids.length) return m;
    const rows = (await this.q(
      `SELECT parent_id, COUNT(*) n FROM treehole_note WHERE parent_id IN (${marks(
        ids.length
      )}) AND ${PUBLIC_WHERE} GROUP BY parent_id`,
      ids
    )) as any[];
    rows.forEach(r => m.set(num(r.parent_id), num(r.n)));
    return m;
  }

  private async myReactions(
    ids: number[],
    userId?: string
  ): Promise<Map<number, ReactionType[]>> {
    const m = new Map<number, ReactionType[]>();
    if (!ids.length || !userId) return m;
    const rows = (await this.q(
      `SELECT note_id, type FROM treehole_reaction WHERE user_id = ? AND note_id IN (${marks(
        ids.length
      )})`,
      [userId, ...ids]
    )) as any[];
    for (const r of rows) {
      const k = num(r.note_id);
      if (!m.has(k)) m.set(k, []);
      m.get(k)!.push(r.type);
    }
    return m;
  }

  /** 库里的行 → 对外视图（不带 user_id，不带是否初始内容）。 */
  private async toViews(
    rows: NoteRow[],
    viewerId?: string
  ): Promise<NoteView[]> {
    const ids = rows.map(r => num(r.id));
    const [reacts, comments, followups, mine, faces] = await Promise.all([
      this.reactionCounts(ids),
      this.commentCounts(ids),
      this.followupCounts(ids),
      this.myReactions(ids, viewerId),
      this.faces(rows),
    ]);
    return rows.map((r, i) => {
      const id = num(r.id);
      const types = reactionsFor(r.mood);
      const real = reacts.get(id) || {};
      let base: Record<string, number> = {};
      if (r.is_seed && r.seed_reacts) {
        try {
          base = JSON.parse(r.seed_reacts) || {};
        } catch {
          base = {};
        }
      }
      const ageHours = num(r.age_min) / 60;
      const reactions: Partial<Record<ReactionType, number>> = {};
      for (const t of types) {
        const n = num(real[t]) + seedRamp(num(base[t]), ageHours);
        if (n > 0) reactions[t] = n;
      }
      const isMine = !!viewerId && String(r.user_id) === String(viewerId);
      const v: NoteView = {
        id,
        alias: faces[i].name,
        avatar: faces[i].avatar,
        avatarSeed: faces[i].avatarSeed,
        mood: r.mood,
        moodText: r.mood === 'custom' ? r.mood_text || null : null,
        content: r.content,
        replyMode: r.reply_mode,
        tag: r.tag,
        time: num(r.ts),
        reactionTypes: types,
        reactions,
        myReactions: mine.get(id) || [],
        commentCount: comments.get(id) || 0,
        followupCount: followups.get(id) || 0,
        hasIris: !!r.iris_reply,
        comforted: !!r.comforted,
        mine: isMine,
      };
      if (isMine) {
        v.status = r.status;
        v.visibility = r.visibility;
        v.feel = r.feel;
      }
      return v;
    });
  }

  /**
   * 信息流。只有两种看法：
   * - stage：和看的人走到同一步的排在前面，相邻的一步其次，后面仍然是全部纸条，不会看空；
   * - all：全部纸条，按新旧排，没人接住的真实纸条顶在前面。
   * 量小：取最近 300 张在内存里排序再分页。
   */
  async feed(p: {
    tab: 'stage' | 'all';
    viewerId?: string;
    /** stage 按这个状态排 */
    state?: ViewerState;
    offset?: number;
    limit?: number;
  }): Promise<{
    items: NoteView[];
    total: number;
    hasMore: boolean;
    /** stage：墙上和看的人同一步的纸条一共多少张 */
    sameCount?: number;
  }> {
    await this.ensureSchema();
    const rows = (await this.q(
      `SELECT ${NOTE_COLS} FROM treehole_note WHERE ${PUBLIC_WHERE} AND parent_id IS NULL
       ORDER BY publish_at DESC, id DESC LIMIT 300`
    )) as NoteRow[];
    let ordered = rows;
    const whys = new Map<number, RecWhy>();
    const byStage = p.tab === 'stage';
    if (rows.length) {
      const ids = rows.map(r => num(r.id));
      const [reacts, comments, followups, mine] = await Promise.all([
        this.reactionCounts(ids),
        this.commentCounts(ids, true),
        byStage
          ? this.followupCounts(ids)
          : Promise.resolve(new Map<number, number>()),
        byStage
          ? this.myReactions(ids, p.viewerId)
          : Promise.resolve(new Map<number, ReactionType[]>()),
      ]);
      const inputs = rows.map(r => {
        const id = num(r.id);
        const rc = Object.values(reacts.get(id) || {}).reduce(
          (a, b) => a + b,
          0
        );
        return {
          id,
          ageHours: num(r.age_min) / 60,
          responses: rc + (comments.get(id) || 0),
          isSeed: !!r.is_seed,
          mood: r.mood,
          field: fieldOf(r.tag),
          moved: !!r.comforted || (followups.get(id) || 0) > 0,
          reacted: (mine.get(id) || []).length > 0,
          mine: !!p.viewerId && String(r.user_id) === String(p.viewerId),
          row: r,
        };
      });
      if (byStage) {
        const ranked = recommendFeed(inputs, p.state || {});
        ordered = ranked.map(x => x.row.row);
        for (const x of ranked) if (x.why) whys.set(x.row.id, x.why);
      } else ordered = rankFeed(inputs).map(x => x.row);
    }
    const offset = Math.max(0, Math.floor(p.offset || 0));
    const limit = Math.min(30, Math.max(1, Math.floor(p.limit || 12)));
    const page = ordered.slice(offset, offset + limit);
    const items = await this.toViews(page, p.viewerId);
    for (const item of items) {
      const why = whys.get(item.id);
      if (why) item.why = why;
    }
    const stage = p.state?.mood;
    return {
      items,
      total: ordered.length,
      hasMore: offset + limit < ordered.length,
      sameCount:
        byStage && stage && stage !== 'custom'
          ? rows.filter(r => r.mood === stage).length
          : undefined,
    };
  }

  /**
   * 看的人除了「走到哪一步」之外的状态，只用 ta 自己在树洞里留下的东西：
   * 最近一次写完说「还是堵着」算「堵着」；方向取最近一张带身份标签的纸条。
   */
  async viewerExtras(
    userId: string
  ): Promise<Pick<ViewerState, 'stuck' | 'field'>> {
    await this.ensureSchema();
    const [notes, vents] = await Promise.all([
      this.q(
        `SELECT tag, feel, TIMESTAMPDIFF(MINUTE, created_at, NOW()) / 60 AS age_h FROM treehole_note
          WHERE user_id = ? AND is_seed = 0 AND status <> 'removed' ORDER BY id DESC LIMIT 5`,
        [userId]
      ) as Promise<any[]>,
      this.q(
        'SELECT feel, TIMESTAMPDIFF(MINUTE, created_at, NOW()) / 60 AS age_h FROM treehole_vent WHERE user_id = ? ORDER BY id DESC LIMIT 1',
        [userId]
      ) as Promise<any[]>,
    ]);
    // 最近一次写完的感受（纸条和撕掉的里取更近的那次）
    const lastFelt = [...notes, ...vents]
      .filter(r => r.feel && num(r.age_h) <= 168)
      .sort((a, b) => num(a.age_h) - num(b.age_h))[0];
    const tagged = notes.find(n => fieldOf(n.tag));
    return {
      stuck: lastFelt?.feel === 'stuck',
      field: tagged ? fieldOf(tagged.tag) : undefined,
    };
  }

  /** 详情：公开的谁都能看（登录后）；没公开的只有本人。返回 null 表示看不到。 */
  async noteDetail(
    id: number,
    viewerId?: string,
    isAdmin = false
  ): Promise<{
    note: NoteView;
    iris: { text: string; time: number } | null;
    wantIris: boolean;
    comments: CommentView[];
    followups: { id: number; content: string; mood: Mood; time: number }[];
    risk: Risk;
  } | null> {
    const row = await this.noteRow(id);
    if (!row || row.parent_id) return null;
    const isMine = !!viewerId && String(row.user_id) === String(viewerId);
    const isPublic =
      row.status === 'approved' &&
      row.visibility === 'public' &&
      num(row.age_min) >= 0;
    if (!isPublic && !isMine && !isAdmin) return null;
    if (row.status === 'removed' && !isAdmin) return null;
    const [note] = await this.toViews([row], viewerId);
    const cRows = (await this.q(
      `SELECT id, user_id, alias, content, status, is_owner, is_admin, is_seed, UNIX_TIMESTAMP(created_at) AS ts
       FROM treehole_comment
       WHERE note_id = ? AND created_at <= NOW() AND (status = 'approved' ${
         viewerId ? "OR (user_id = ? AND status = 'pending')" : ''
       })
       ORDER BY created_at ASC, id ASC LIMIT 200`,
      viewerId ? [id, viewerId] : [id]
    )) as any[];
    // 洞主的评论和纸条同一个署名（初始纸条的洞主评论也一样），管理员单独一个
    const cFaces = await this.faces(
      cRows.map(c =>
        c.is_owner
          ? { user_id: row.user_id, alias: row.alias, is_seed: row.is_seed }
          : c
      )
    );
    const comments: CommentView[] = cRows.map((c, i) => {
      const mine = !!viewerId && String(c.user_id) === String(viewerId);
      const face = c.is_admin ? ADMIN_FACE : cFaces[i];
      return {
        id: num(c.id),
        alias: face.name,
        avatar: face.avatar,
        avatarSeed: face.avatarSeed,
        content: c.content,
        time: num(c.ts),
        isOwner: !!c.is_owner,
        isAdmin: !!c.is_admin,
        mine,
        ...(mine && c.status !== 'approved' ? { status: c.status } : {}),
      };
    });
    const fRows = (await this.q(
      `SELECT id, content, mood, UNIX_TIMESTAMP(publish_at) AS ts FROM treehole_note
       WHERE parent_id = ? AND publish_at <= NOW() AND (status = 'approved' ${
         isMine ? "OR status = 'pending'" : ''
       })
       ORDER BY publish_at ASC, id ASC`,
      [id]
    )) as any[];
    return {
      note,
      iris: row.iris_reply
        ? { text: row.iris_reply, time: num(row.iris_ts) }
        : null,
      wantIris: !!row.want_iris,
      comments,
      followups: fRows.map(f => ({
        id: num(f.id),
        content: f.content,
        mood: f.mood,
        time: num(f.ts),
      })),
      risk: isMine || isAdmin ? row.risk : 'none',
    };
  }

  async setIris(id: number, text: string): Promise<void> {
    await this.q(
      'UPDATE treehole_note SET iris_reply = ?, iris_at = NOW() WHERE id = ? AND iris_reply IS NULL',
      [text, id]
    );
  }

  async setFeel(id: number, userId: string, feel: string): Promise<boolean> {
    const r = await this.q(
      'UPDATE treehole_note SET feel = ? WHERE id = ? AND user_id = ?',
      [feel, id, userId]
    );
    return num(r?.affectedRows) > 0;
  }

  async setComforted(id: number, userId: string): Promise<boolean> {
    const r = await this.q(
      'UPDATE treehole_note SET comforted = 1 WHERE id = ? AND user_id = ? AND comforted = 0',
      [id, userId]
    );
    return num(r?.affectedRows) > 0;
  }

  /** 本人删除：纸条从墙上拿掉（库里留痕，日志留存要求）。 */
  async removeNote(id: number, userId: string): Promise<boolean> {
    const r = await this.q(
      "UPDATE treehole_note SET status = 'removed' WHERE (id = ? OR parent_id = ?) AND user_id = ?",
      [id, id, userId]
    );
    return num(r?.affectedRows) > 0;
  }

  async logVent(p: {
    userId?: string | null;
    mood?: string;
    length: number;
    feel?: string | null;
  }): Promise<void> {
    await this.ensureSchema();
    await this.q(
      'INSERT INTO treehole_vent (user_id, mood, length, feel) VALUES (?, ?, ?, ?)',
      [
        p.userId || null,
        p.mood || '',
        Math.max(0, Math.min(100000, Math.floor(p.length || 0))),
        p.feel || null,
      ]
    );
  }

  /** 两分钟内同一个人发过一模一样的内容（网络重试 / 连点）：直接认作同一张，不重复建。 */
  async recentDuplicate(
    userId: string,
    rawContent: string,
    parentId?: number | null
  ): Promise<NoteRow | null> {
    await this.ensureSchema();
    const rows = (await this.q(
      `SELECT ${NOTE_COLS} FROM treehole_note
       WHERE user_id = ? AND COALESCE(raw_content, content) = ? AND COALESCE(parent_id, 0) = ?
         AND status <> 'removed' AND created_at >= DATE_SUB(NOW(), INTERVAL 2 MINUTE)
       ORDER BY id DESC LIMIT 1`,
      [userId, rawContent, parentId || 0]
    )) as NoteRow[];
    return rows[0] || null;
  }

  // ---------- 和 Iris 接着聊 ----------

  async talkList(
    noteId: number
  ): Promise<{ role: 'user' | 'iris'; content: string; time: number }[]> {
    await this.ensureSchema();
    const rows = (await this.q(
      'SELECT role, content, UNIX_TIMESTAMP(created_at) AS ts FROM treehole_talk WHERE note_id = ? ORDER BY id ASC LIMIT 200',
      [noteId]
    )) as any[];
    return rows.map(r => ({
      role: r.role,
      content: r.content,
      time: num(r.ts),
    }));
  }

  async talkAdd(
    noteId: number,
    userId: string,
    role: 'user' | 'iris',
    content: string
  ): Promise<void> {
    await this.q(
      'INSERT INTO treehole_talk (note_id, user_id, role, content) VALUES (?, ?, ?, ?)',
      [noteId, userId, role, content]
    );
  }

  /** 这个人今天（24 小时内）一共和 Iris 说了多少句，全站防刷用。 */
  async talkCountRecent(userId: string): Promise<number> {
    await this.ensureSchema();
    const rows = (await this.q(
      "SELECT COUNT(*) n FROM treehole_talk WHERE user_id = ? AND role = 'user' AND created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR)",
      [userId]
    )) as any[];
    return num(rows[0]?.n);
  }

  // ---------- 回应 ----------

  /** 点一下加上，再点一下拿掉。返回现在是否点着。 */
  async toggleReaction(
    noteId: number,
    userId: string,
    type: ReactionType,
    phrase?: string | null
  ): Promise<{ on: boolean; first: boolean }> {
    await this.ensureSchema();
    const had = (await this.q(
      'SELECT id FROM treehole_reaction WHERE note_id = ? AND user_id = ? AND type = ? LIMIT 1',
      [noteId, userId, type]
    )) as any[];
    if (had.length && !phrase) {
      await this.q('DELETE FROM treehole_reaction WHERE id = ?', [had[0].id]);
      return { on: false, first: false };
    }
    await this.q(
      'INSERT INTO treehole_reaction (note_id, user_id, type, phrase) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE phrase = COALESCE(VALUES(phrase), phrase)',
      [noteId, userId, type, phrase || null]
    );
    return { on: true, first: !had.length };
  }

  // ---------- 评论 ----------

  async addComment(p: {
    noteId: number;
    userId: string;
    alias: string;
    content: string;
    rawContent: string;
    status: 'approved' | 'pending';
    risk: Risk;
    riskNote?: string;
    isOwner: boolean;
    isAdmin: boolean;
  }): Promise<number> {
    await this.ensureSchema();
    const r = await this.q(
      `INSERT INTO treehole_comment (note_id, user_id, alias, content, raw_content, status, risk, risk_note, is_owner, is_admin)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        p.noteId,
        p.userId,
        p.alias,
        p.content,
        p.rawContent === p.content ? null : p.rawContent,
        p.status,
        p.risk,
        p.riskNote ? p.riskNote.slice(0, 255) : null,
        p.isOwner ? 1 : 0,
        p.isAdmin ? 1 : 0,
      ]
    );
    return num(r?.insertId);
  }

  /** 评论的作者或者洞主可以拿掉一条评论。 */
  async removeComment(id: number, userId: string): Promise<boolean> {
    const r = await this.q(
      `UPDATE treehole_comment c JOIN treehole_note n ON n.id = c.note_id
       SET c.status = 'removed' WHERE c.id = ? AND (c.user_id = ? OR n.user_id = ?)`,
      [id, userId, userId]
    );
    return num(r?.affectedRows) > 0;
  }

  async commentRow(id: number): Promise<{
    id: number;
    note_id: number;
    user_id: string;
    status: string;
  } | null> {
    const rows = (await this.q(
      'SELECT id, note_id, user_id, status FROM treehole_comment WHERE id = ? LIMIT 1',
      [id]
    )) as any[];
    return rows[0] || null;
  }

  /** 评论过这张纸条的真实用户（洞主说「有被安慰到」时通知他们）。 */
  async commenters(noteId: number, exceptUserId: string): Promise<string[]> {
    const rows = (await this.q(
      "SELECT DISTINCT user_id FROM treehole_comment WHERE note_id = ? AND status = 'approved' AND is_seed = 0 AND user_id <> ?",
      [noteId, exceptUserId]
    )) as any[];
    return rows.map(r => String(r.user_id));
  }

  /** 回应过这张纸条的真实用户（洞主写了后续时通知他们）。 */
  async reactors(noteId: number, exceptUserId: string): Promise<string[]> {
    const rows = (await this.q(
      'SELECT DISTINCT user_id FROM treehole_reaction WHERE note_id = ? AND user_id <> ?',
      [noteId, exceptUserId]
    )) as any[];
    return rows.map(r => String(r.user_id));
  }

  // ---------- 举报 ----------

  /** 记一条举报；同一个人对同一条只算一次。返回这条内容现在被几个人举报、是否刚被折叠。 */
  async report(p: {
    targetType: 'note' | 'comment';
    targetId: number;
    userId: string;
    reason: string;
  }): Promise<{ count: number; hidden: boolean; fresh: boolean }> {
    await this.ensureSchema();
    const r = await this.q(
      'INSERT IGNORE INTO treehole_report (target_type, target_id, user_id, reason) VALUES (?, ?, ?, ?)',
      [p.targetType, p.targetId, p.userId, p.reason.slice(0, 200)]
    );
    const rows = (await this.q(
      'SELECT COUNT(*) n FROM treehole_report WHERE target_type = ? AND target_id = ?',
      [p.targetType, p.targetId]
    )) as any[];
    const count = num(rows[0]?.n);
    let hidden = false;
    if (count >= LIMITS.reportsToHide) {
      const table =
        p.targetType === 'note' ? 'treehole_note' : 'treehole_comment';
      const u = await this.q(
        `UPDATE ${table} SET status = 'hidden', risk_note = '举报达到上限自动折叠' WHERE id = ? AND status = 'approved'`,
        [p.targetId]
      );
      hidden = num(u?.affectedRows) > 0;
    }
    return { count, hidden, fresh: num(r?.affectedRows) > 0 };
  }

  // ---------- 通知 ----------

  /** 同一张纸条、同一种、还没读的通知合并成一条（「3 个人摸了摸你的头」）。 */
  async notify(
    userId: string,
    kind: string,
    noteId: number,
    text: string,
    /** 铃铛里显示的那句话；不给就用纸条原文（评论会给评论内容） */
    excerpt?: string
  ): Promise<void> {
    if (!userId || userId === 'seed') return;
    await this.ensureSchema();
    const had = (await this.q(
      'SELECT id FROM treehole_notice WHERE user_id = ? AND kind = ? AND note_id = ? AND read_at IS NULL LIMIT 1',
      [userId, kind, noteId]
    )) as any[];
    if (had.length) {
      await this.q(
        'UPDATE treehole_notice SET cnt = cnt + 1, text = ?, updated_at = NOW() WHERE id = ?',
        [text.slice(0, 200), had[0].id]
      );
    } else {
      await this.q(
        'INSERT INTO treehole_notice (user_id, kind, note_id, text) VALUES (?, ?, ?, ?)',
        [userId, kind, noteId, text.slice(0, 200)]
      );
    }
    if (this.onNotify) {
      let quote = excerpt || '';
      if (!quote) {
        const note = (await this.q(
          'SELECT LEFT(content, 120) AS c FROM treehole_note WHERE id = ?',
          [noteId]
        ).catch(() => [])) as any[];
        quote = note[0]?.c || '';
      }
      await this.onNotify(userId, kind, noteId, text, quote).catch(
        () => undefined
      );
    }
  }

  async unreadCount(userId: string): Promise<number> {
    await this.ensureSchema();
    const rows = (await this.q(
      'SELECT COUNT(*) n FROM treehole_notice WHERE user_id = ? AND read_at IS NULL',
      [userId]
    )) as any[];
    return num(rows[0]?.n);
  }

  async notices(userId: string): Promise<
    {
      id: number;
      kind: string;
      noteId: number;
      count: number;
      text: string;
      time: number;
      read: boolean;
    }[]
  > {
    await this.ensureSchema();
    const rows = (await this.q(
      `SELECT id, kind, note_id, cnt, text, UNIX_TIMESTAMP(updated_at) AS ts, read_at FROM treehole_notice
       WHERE user_id = ? ORDER BY updated_at DESC, id DESC LIMIT 50`,
      [userId]
    )) as any[];
    return rows.map(r => ({
      id: num(r.id),
      kind: r.kind,
      noteId: num(r.note_id),
      count: num(r.cnt),
      text: r.text,
      time: num(r.ts),
      read: !!r.read_at,
    }));
  }

  async markRead(userId: string): Promise<void> {
    await this.ensureSchema();
    await this.q(
      'UPDATE treehole_notice SET read_at = NOW() WHERE user_id = ? AND read_at IS NULL',
      [userId]
    );
  }

  // ---------- 我的树洞 ----------

  async mine(userId: string): Promise<{
    notes: NoteView[];
    moods: { day: string; mood: Mood; text: string | null }[];
    stats: {
      notes: number;
      received: number;
      sent: number;
      lighter: number;
      feels: number;
    };
  }> {
    await this.ensureSchema();
    const rows = (await this.q(
      `SELECT ${NOTE_COLS} FROM treehole_note WHERE user_id = ? AND parent_id IS NULL AND status <> 'removed'
       ORDER BY publish_at DESC, id DESC LIMIT 100`,
      [userId]
    )) as NoteRow[];
    const notes = await this.toViews(rows, userId);
    const moods = (await this.q(
      'SELECT day, mood, mood_text FROM treehole_checkin WHERE user_id = ? AND created_at >= DATE_SUB(NOW(), INTERVAL 35 DAY) ORDER BY day ASC',
      [userId]
    )) as any[];
    const one = async (sql: string, params: any[]) =>
      num(((await this.q(sql, params)) as any[])[0]?.n);
    const received =
      (await one(
        'SELECT COUNT(*) n FROM treehole_reaction r JOIN treehole_note n ON n.id = r.note_id WHERE n.user_id = ? AND r.user_id <> ?',
        [userId, userId]
      )) +
      (await one(
        "SELECT COUNT(*) n FROM treehole_comment c JOIN treehole_note n ON n.id = c.note_id WHERE n.user_id = ? AND c.user_id <> ? AND c.status = 'approved'",
        [userId, userId]
      ));
    const sent = await one(
      'SELECT COUNT(*) n FROM treehole_reaction WHERE user_id = ?',
      [userId]
    );
    const feels = await one(
      'SELECT COUNT(*) n FROM treehole_note WHERE user_id = ? AND feel IS NOT NULL',
      [userId]
    );
    const lighter = await one(
      "SELECT COUNT(*) n FROM treehole_note WHERE user_id = ? AND feel = 'lighter'",
      [userId]
    );
    return {
      notes,
      moods: moods.map(m => ({
        day: String(m.day),
        mood: m.mood,
        text: m.mood === 'custom' ? m.mood_text || null : null,
      })),
      stats: { notes: rows.length, received, sent, lighter, feels },
    };
  }

  // ---------- 审核台 ----------

  async adminQueue(): Promise<{
    notes: any[];
    comments: any[];
    reports: any[];
  }> {
    await this.ensureSchema();
    const notes = (await this.q(
      `SELECT n.id, n.user_id, n.alias, n.mood, n.mood_text, n.content, n.raw_content, n.status, n.risk, n.risk_note,
              n.visibility, n.parent_id, UNIX_TIMESTAMP(n.created_at) AS ts
       FROM treehole_note n
       WHERE n.is_seed = 0 AND (n.status IN ('pending', 'hidden') OR (n.risk_note LIKE '模型不可用%' AND n.created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)))
       ORDER BY FIELD(n.risk, 'crisis2', 'crisis3') DESC, n.created_at DESC LIMIT 100`
    )) as any[];
    const comments = (await this.q(
      `SELECT c.id, c.note_id, c.user_id, c.alias, c.content, c.raw_content, c.status, c.risk, c.risk_note,
              UNIX_TIMESTAMP(c.created_at) AS ts
       FROM treehole_comment c
       WHERE c.is_seed = 0 AND c.status IN ('pending', 'hidden') ORDER BY c.created_at DESC LIMIT 100`
    )) as any[];
    const reports = (await this.q(
      `SELECT target_type, target_id, COUNT(*) n, GROUP_CONCAT(reason SEPARATOR ' / ') AS reasons, UNIX_TIMESTAMP(MAX(created_at)) AS ts
       FROM treehole_report WHERE handled = 0 GROUP BY target_type, target_id ORDER BY MAX(created_at) DESC LIMIT 100`
    )) as any[];
    // 被举报的原文：管理后台直接看得到，不用再去用户端翻
    const texts = new Map<string, { content: string; noteId: number }>();
    for (const type of ['note', 'comment'] as const) {
      const ids = reports
        .filter(r => r.target_type === type)
        .map(r => num(r.target_id));
      if (!ids.length) continue;
      const found = (await this.q(
        type === 'note'
          ? `SELECT id, id AS note_id, content FROM treehole_note WHERE id IN (${marks(
              ids.length
            )})`
          : `SELECT id, note_id, content FROM treehole_comment WHERE id IN (${marks(
              ids.length
            )})`,
        ids
      )) as any[];
      for (const f of found)
        texts.set(`${type}:${num(f.id)}`, {
          content: f.content,
          noteId: num(f.note_id),
        });
    }
    // 账号就是手机号。平时只露前三后四；危机内容给完整号码，方便必要时联系本人
    const mask = (p: unknown, risk?: string) => {
      const v = String(p || '');
      return risk === 'crisis2' || risk === 'crisis3'
        ? v
        : v.replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');
    };
    return {
      notes: notes.map(n => ({
        id: num(n.id),
        phone: mask(n.user_id, n.risk),
        alias: n.alias,
        mood: n.mood,
        moodText: n.mood_text || null,
        content: n.raw_content || n.content,
        shown: n.content,
        status: n.status,
        risk: n.risk,
        riskNote: n.risk_note,
        visibility: n.visibility,
        isFollowup: !!n.parent_id,
        time: num(n.ts),
      })),
      comments: comments.map(c => ({
        id: num(c.id),
        noteId: num(c.note_id),
        phone: mask(c.user_id, c.risk),
        alias: c.alias,
        content: c.raw_content || c.content,
        status: c.status,
        risk: c.risk,
        riskNote: c.risk_note,
        time: num(c.ts),
      })),
      reports: reports.map(r => ({
        targetType: r.target_type,
        targetId: num(r.target_id),
        noteId: texts.get(`${r.target_type}:${num(r.target_id)}`)?.noteId || 0,
        content:
          texts.get(`${r.target_type}:${num(r.target_id)}`)?.content || '',
        count: num(r.n),
        reasons: r.reasons,
        time: num(r.ts),
      })),
    };
  }

  /** 人工处理：approve 放出、reject 不公开（本人仍可见）、hide 折叠。返回被处理内容的作者，用来发通知。 */
  async adminReview(p: {
    targetType: 'note' | 'comment';
    id: number;
    action: 'approve' | 'reject' | 'hide';
  }): Promise<{ userId: string; noteId: number } | null> {
    await this.ensureSchema();
    const status =
      p.action === 'approve'
        ? 'approved'
        : p.action === 'reject'
        ? 'rejected'
        : 'hidden';
    if (p.targetType === 'note') {
      const row = await this.noteRow(p.id);
      if (!row) return null;
      // 三级危机内容不允许公开，只能保持不公开
      if (p.action === 'approve' && row.risk === 'crisis3') return null;
      await this.q(
        // 模型不可用时放行的纸条，人工看过之后从队列里消掉
        "UPDATE treehole_note SET status = ?, publish_at = IF(? = 1, NOW(), publish_at), risk_note = IF(? = 1 AND risk_note LIKE '模型不可用%', CONCAT('人工已看：', risk_note), risk_note) WHERE id = ?",
        [
          status,
          p.action === 'approve' && row.status === 'pending' ? 1 : 0,
          p.action === 'approve' ? 1 : 0,
          p.id,
        ]
      );
      await this.q(
        "UPDATE treehole_report SET handled = 1 WHERE target_type = 'note' AND target_id = ?",
        [p.id]
      );
      return {
        userId: String(row.user_id),
        noteId: num(row.parent_id) || num(row.id),
      };
    }
    const c = await this.commentRow(p.id);
    if (!c) return null;
    await this.q('UPDATE treehole_comment SET status = ? WHERE id = ?', [
      status,
      p.id,
    ]);
    await this.q(
      "UPDATE treehole_report SET handled = 1 WHERE target_type = 'comment' AND target_id = ?",
      [p.id]
    );
    return { userId: String(c.user_id), noteId: num(c.note_id) };
  }

  /** 每周看的健康指标（不含初始内容）。 */
  async adminOverview(): Promise<Record<string, number>> {
    await this.ensureSchema();
    const one = async (sql: string) =>
      num(((await this.q(sql)) as any[])[0]?.n);
    const realNotes = await one(
      "SELECT COUNT(*) n FROM treehole_note WHERE is_seed = 0 AND parent_id IS NULL AND status = 'approved' AND visibility = 'public'"
    );
    const privateNotes = await one(
      "SELECT COUNT(*) n FROM treehole_note WHERE is_seed = 0 AND visibility = 'private'"
    );
    const weekNotes = await one(
      'SELECT COUNT(*) n FROM treehole_note WHERE is_seed = 0 AND created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)'
    );
    const weekParticipants = await one(
      `SELECT COUNT(*) n FROM (
         SELECT user_id FROM treehole_note WHERE is_seed = 0 AND created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)
         UNION SELECT user_id FROM treehole_reaction WHERE created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)
         UNION SELECT user_id FROM treehole_comment WHERE is_seed = 0 AND created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)
       ) t`
    );
    const weekResponders = await one(
      `SELECT COUNT(*) n FROM (
         SELECT user_id FROM treehole_reaction WHERE created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)
         UNION SELECT user_id FROM treehole_comment WHERE is_seed = 0 AND created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)
       ) t`
    );
    const weekCheckins = await one(
      'SELECT COUNT(DISTINCT user_id) n FROM treehole_checkin WHERE created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)'
    );
    // 发出 24 小时以上、仍没有任何真人回应的公开纸条
    const aged = await one(
      "SELECT COUNT(*) n FROM treehole_note WHERE is_seed = 0 AND parent_id IS NULL AND status = 'approved' AND visibility = 'public' AND created_at <= DATE_SUB(NOW(), INTERVAL 24 HOUR)"
    );
    const agedZero = await one(
      `SELECT COUNT(*) n FROM treehole_note n WHERE n.is_seed = 0 AND n.parent_id IS NULL AND n.status = 'approved' AND n.visibility = 'public'
         AND n.created_at <= DATE_SUB(NOW(), INTERVAL 24 HOUR)
         AND NOT EXISTS (SELECT 1 FROM treehole_reaction r WHERE r.note_id = n.id AND r.user_id <> n.user_id)
         AND NOT EXISTS (SELECT 1 FROM treehole_comment c WHERE c.note_id = n.id AND c.user_id <> n.user_id AND c.status = 'approved')`
    );
    const feels = await one(
      'SELECT (SELECT COUNT(*) FROM treehole_note WHERE is_seed = 0 AND feel IS NOT NULL) + (SELECT COUNT(*) FROM treehole_vent WHERE feel IS NOT NULL) AS n'
    );
    const lighter = await one(
      "SELECT (SELECT COUNT(*) FROM treehole_note WHERE is_seed = 0 AND feel = 'lighter') + (SELECT COUNT(*) FROM treehole_vent WHERE feel = 'lighter') AS n"
    );
    const vents = await one('SELECT COUNT(*) n FROM treehole_vent');
    const seedsLive = await one(
      "SELECT COUNT(*) n FROM treehole_note WHERE is_seed = 1 AND parent_id IS NULL AND status = 'approved' AND publish_at <= NOW()"
    );
    const seedsQueued = await one(
      "SELECT COUNT(*) n FROM treehole_note WHERE is_seed = 1 AND parent_id IS NULL AND status = 'approved' AND publish_at > NOW()"
    );
    const seedsHidden = await one(
      "SELECT COUNT(*) n FROM treehole_note WHERE is_seed = 1 AND parent_id IS NULL AND status = 'hidden'"
    );
    return {
      realNotes,
      privateNotes,
      weekNotes,
      weekParticipants,
      weekResponders,
      weekCheckins,
      aged,
      agedZero,
      feels,
      lighter,
      vents,
      seedsLive,
      seedsQueued,
      seedsHidden,
    };
  }
  /**
   * 树洞的行为数据（审核台「数据」一栏，也是导出的来源）。
   *
   * 两个来源：树洞自己的表（发了什么、回应了什么，是准的）和统一埋点表 event_log 里
   * treehole_ 开头的事件（看了什么、点了什么、写到哪一步放弃的）。初始内容不算，
   * exclude 里的内部账号不算。event_log 查不到时（表不存在）行为部分留空，不报错。
   * 日期按北京时间分天。
   */
  async adminStats(days: number, exclude: string[] = []): Promise<AdminStats> {
    await this.ensureSchema();
    const span = Math.min(90, Math.max(1, Math.floor(days) || 7));
    const off = num(
      (
        (await this.q(
          'SELECT TIMESTAMPDIFF(MINUTE, UTC_TIMESTAMP(), NOW()) AS off'
        )) as any[]
      )[0]?.off
    );
    // 库的时钟不一定是北京时间：先算出差多少分钟，分天时补上
    const shift = 480 - off;
    const dayOf = (col: string) =>
      `DATE_FORMAT(DATE_ADD(${col}, INTERVAL ${shift} MINUTE), '%Y-%m-%d')`;
    const since = (col: string) =>
      `${col} >= DATE_SUB(NOW(), INTERVAL ${span} DAY)`;
    const ex = exclude.map(String).filter(Boolean);
    const notIn = (col: string) =>
      ex.length
        ? ` AND (${col} IS NULL OR ${col} NOT IN (${marks(ex.length)}))`
        : '';
    const rows = (sql: string, times = 1) =>
      this.q(sql, ex.length ? Array(times).fill(ex).flat() : []) as Promise<
        any[]
      >;

    const daily = new Map<string, AdminStats['daily'][number]>();
    const today = Date.now() + 8 * 3600 * 1000;
    for (let i = span - 1; i >= 0; i--) {
      const day = new Date(today - i * 86400000).toISOString().slice(0, 10);
      daily.set(day, {
        day,
        visitors: 0,
        notes: 0,
        vents: 0,
        reactions: 0,
        comments: 0,
        checkins: 0,
      });
    }
    const fill = (
      list: any[],
      key: Exclude<keyof AdminStats['daily'][number], 'day'>
    ) => {
      for (const r of list) {
        const d = daily.get(String(r.bj_day));
        if (d) d[key] = num(r.n);
      }
    };
    const [notes, vents, reactions, comments, checkins] = await Promise.all([
      rows(
        `SELECT ${dayOf('created_at')} AS bj_day, COUNT(*) n FROM treehole_note
          WHERE is_seed = 0 AND ${since('created_at')}${notIn(
          'user_id'
        )} GROUP BY bj_day`
      ),
      rows(
        `SELECT ${dayOf('created_at')} AS bj_day, COUNT(*) n FROM treehole_vent
          WHERE ${since('created_at')}${notIn('user_id')} GROUP BY bj_day`
      ),
      rows(
        `SELECT ${dayOf(
          'created_at'
        )} AS bj_day, COUNT(*) n FROM treehole_reaction
          WHERE ${since('created_at')}${notIn('user_id')} GROUP BY bj_day`
      ),
      rows(
        `SELECT ${dayOf(
          'created_at'
        )} AS bj_day, COUNT(*) n FROM treehole_comment
          WHERE is_seed = 0 AND ${since('created_at')}${notIn(
          'user_id'
        )} GROUP BY bj_day`
      ),
      rows(
        `SELECT ${dayOf(
          'created_at'
        )} AS bj_day, COUNT(*) n FROM treehole_checkin
          WHERE ${since('created_at')}${notIn('user_id')} GROUP BY bj_day`
      ),
    ]);
    fill(notes, 'notes');
    fill(vents, 'vents');
    fill(reactions, 'reactions');
    fill(comments, 'comments');
    fill(checkins, 'checkins');

    // 写到哪去了、想要什么回应、各种心情、写完的感受
    const [dest, modes, moods, feels, iris, talk] = await Promise.all([
      rows(
        `SELECT visibility AS k, COUNT(*) n FROM treehole_note
          WHERE is_seed = 0 AND parent_id IS NULL AND ${since(
            'created_at'
          )}${notIn('user_id')} GROUP BY visibility`
      ),
      rows(
        `SELECT reply_mode AS k, COUNT(*) n FROM treehole_note
          WHERE is_seed = 0 AND parent_id IS NULL AND visibility = 'public' AND ${since(
            'created_at'
          )}${notIn('user_id')} GROUP BY reply_mode`
      ),
      rows(
        `SELECT mood AS k, src, SUM(n) AS n FROM (
           SELECT mood, 'notes' AS src, COUNT(*) n FROM treehole_note
            WHERE is_seed = 0 AND parent_id IS NULL AND ${since(
              'created_at'
            )}${notIn('user_id')} GROUP BY mood
           UNION ALL
           SELECT mood, 'checkins' AS src, COUNT(*) n FROM treehole_checkin
            WHERE ${since('created_at')}${notIn('user_id')} GROUP BY mood
           UNION ALL
           SELECT mood, 'vents' AS src, COUNT(*) n FROM treehole_vent
            WHERE mood <> '' AND ${since('created_at')}${notIn(
          'user_id'
        )} GROUP BY mood
         ) t GROUP BY mood, src`,
        3
      ),
      rows(
        `SELECT k, feel, SUM(n) AS n FROM (
           SELECT visibility AS k, feel, COUNT(*) n FROM treehole_note
            WHERE is_seed = 0 AND feel IS NOT NULL AND ${since(
              'created_at'
            )}${notIn('user_id')} GROUP BY visibility, feel
           UNION ALL
           SELECT 'tear' AS k, feel, COUNT(*) n FROM treehole_vent
            WHERE feel IS NOT NULL AND ${since('created_at')}${notIn(
          'user_id'
        )} GROUP BY feel
         ) t GROUP BY k, feel`,
        2
      ),
      rows(
        `SELECT COUNT(*) n FROM treehole_note
          WHERE is_seed = 0 AND iris_reply IS NOT NULL AND ${since(
            'created_at'
          )}${notIn('user_id')}`
      ),
      rows(
        `SELECT COUNT(*) n, COUNT(DISTINCT user_id) u FROM treehole_talk
          WHERE role = 'user' AND ${since('created_at')}${notIn('user_id')}`
      ),
    ]);
    const tally = (list: any[]) => {
      const out: Record<string, number> = {};
      for (const r of list) out[String(r.k)] = num(r.n);
      return out;
    };
    const moodSplit: AdminStats['moods'] = {};
    for (const r of moods) {
      const m = (moodSplit[String(r.k)] ||= {
        notes: 0,
        checkins: 0,
        vents: 0,
      });
      m[String(r.src) as 'notes' | 'checkins' | 'vents'] = num(r.n);
    }
    const feelSplit: AdminStats['feels'] = {};
    for (const r of feels) {
      const f = (feelSplit[String(r.k)] ||= { total: 0, lighter: 0 });
      f.total += num(r.n);
      if (r.feel === 'lighter') f.lighter += num(r.n);
    }
    const destSplit = tally(dest);
    destSplit.tear = [...daily.values()].reduce((a, d) => a + d.vents, 0);

    // ---- 行为埋点 ----
    const stats: AdminStats = {
      days: span,
      daily: [...daily.values()],
      dest: destSplit,
      replyModes: tally(modes),
      moods: moodSplit,
      feels: feelSplit,
      iris: {
        letters: num(iris[0]?.n),
        talkTurns: num(talk[0]?.n),
        talkUsers: num(talk[0]?.u),
      },
      eventsReady: false,
      visitors: 0,
      returning: 0,
      funnel: [],
      events: [],
      tabs: {},
      opensByWhy: {},
      gates: {},
    };
    try {
      // 早期用户端里有过审核台页面（page=admin），那些访问不算「来过树洞」
      const notAdminPage =
        " AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(props, '$.page')), '') <> 'admin'";
      const ev = `event LIKE 'treehole\\_%' AND ${since('createTime')}${notIn(
        'userId'
      )}${notAdminPage}`;
      const [byEvent, byDay, active, tabs, whys, gates] = await Promise.all([
        rows(
          `SELECT event, COUNT(*) n, COUNT(DISTINCT userId) u FROM event_log WHERE ${ev} GROUP BY event ORDER BY n DESC`
        ),
        rows(
          `SELECT ${dayOf(
            'createTime'
          )} AS bj_day, COUNT(DISTINCT userId) n FROM event_log
            WHERE event = 'treehole_view' AND ${since('createTime')}${notIn(
            'userId'
          )}${notAdminPage} GROUP BY bj_day`
        ),
        rows(
          `SELECT COUNT(*) n, SUM(d >= 2) r FROM (
             SELECT userId, COUNT(DISTINCT ${dayOf(
               'createTime'
             )}) d FROM event_log
              WHERE event = 'treehole_view' AND ${since('createTime')}${notIn(
            'userId'
          )}${notAdminPage} GROUP BY userId
           ) t`
        ),
        rows(
          `SELECT JSON_UNQUOTE(JSON_EXTRACT(props, '$.tab')) AS k, COUNT(*) n FROM event_log
            WHERE event = 'treehole_feed_view' AND ${since(
              'createTime'
            )}${notIn('userId')} GROUP BY k`
        ),
        rows(
          `SELECT COALESCE(JSON_UNQUOTE(JSON_EXTRACT(props, '$.why')), 'none') AS k, COUNT(*) n FROM event_log
            WHERE event = 'treehole_note_open' AND ${since(
              'createTime'
            )}${notIn('userId')} GROUP BY k`
        ),
        rows(
          `SELECT JSON_UNQUOTE(JSON_EXTRACT(props, '$.action')) AS k, COUNT(*) n FROM event_log
            WHERE event = 'treehole_login_gate' AND ${since(
              'createTime'
            )}${notIn('userId')} GROUP BY k`
        ),
      ]);
      fill(byDay, 'visitors');
      stats.events = byEvent.map(r => ({
        event: String(r.event),
        count: num(r.n),
        users: num(r.u),
      }));
      stats.visitors = num(active[0]?.n);
      stats.returning = num(active[0]?.r);
      stats.tabs = tally(tabs);
      stats.opensByWhy = tally(whys);
      stats.gates = tally(gates);
      const users = (name: string) =>
        stats.events.find(e => e.event === name)?.users || 0;
      // 从进来到说完的每一步各剩多少人（按人去重，不是按次）
      stats.funnel = FUNNEL_STEPS.map(([event, label]) => ({
        event,
        label,
        users: users(event),
      }));
      stats.daily = [...daily.values()];
      stats.eventsReady = true;
    } catch {
      // 埋点表查不到：行为部分留空
    }
    return stats;
  }

  /** 导出树洞埋点明细（管理员下载 CSV 用）。用户标识由调用方打码，这里原样给。 */
  async adminEvents(
    days: number,
    exclude: string[] = [],
    limit = 20000
  ): Promise<
    { time: string; userId: string | null; event: string; props: string }[]
  > {
    const span = Math.min(90, Math.max(1, Math.floor(days) || 7));
    const ex = exclude.map(String).filter(Boolean);
    try {
      const list = (await this.q(
        `SELECT DATE_FORMAT(createTime, '%Y-%m-%d %H:%i:%s') AS time, userId, event, props FROM event_log
          WHERE event LIKE 'treehole\\_%' AND createTime >= DATE_SUB(NOW(), INTERVAL ${span} DAY)${
          ex.length
            ? ` AND (userId IS NULL OR userId NOT IN (${marks(ex.length)}))`
            : ''
        } ORDER BY id DESC LIMIT ${Math.min(50000, Math.max(1, limit))}`,
        ex
      )) as any[];
      return list.map(r => ({
        time: String(r.time),
        userId: r.userId == null ? null : String(r.userId),
        event: String(r.event),
        props:
          typeof r.props === 'string' ? r.props : JSON.stringify(r.props ?? {}),
      }));
    } catch {
      return [];
    }
  }
}
