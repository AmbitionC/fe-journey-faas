import type { QueryFn } from '../../mcp/store';
import {
  LIMITS,
  Mood,
  ReactionType,
  ReplyMode,
  Risk,
  aliasFor,
  questionById,
  rankFeed,
  reactionsFor,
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
  alias: string;
  mood: Mood;
  content: string;
  replyMode: ReplyMode;
  tag: string | null;
  question: { id: string; text: string } | null;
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
  /** 只有本人能看到自己纸条的状态 */
  status?: NoteRow['status'];
  visibility?: NoteRow['visibility'];
  feel?: string | null;
}

export interface CommentView {
  id: number;
  alias: string;
  content: string;
  time: number;
  isOwner: boolean;
  isAdmin: boolean;
  mine: boolean;
  status?: string;
}

const NOTE_COLS = `id, user_id, alias, mood, content, reply_mode, visibility, status, risk, risk_note, tag, question_id,
  parent_id, want_iris, iris_reply, UNIX_TIMESTAMP(iris_at) AS iris_ts, feel, comforted, is_seed, seed_reacts,
  UNIX_TIMESTAMP(publish_at) AS ts, TIMESTAMPDIFF(MINUTE, publish_at, NOW()) AS age_min`;

/** 对所有人可见的纸条 */
const PUBLIC_WHERE =
  "status = 'approved' AND visibility = 'public' AND publish_at <= NOW()";

const num = (v: unknown) => Number(v) || 0;
const marks = (n: number) => Array(n).fill('?').join(',');

export class TreeholeStore {
  private schemaReady: Promise<void> | null = null;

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

  // ---------- 初始内容 ----------

  /**
   * 幂等写入初始内容：按 seed_key 判重，只补库里没有的。时间以写入那一刻为基准，
   * offsetMin 为负是「过去」，为正是之后才到点出现的（墙不会停更）。返回本次新写入的张数。
   */
  async seedMissing(seeds: SeedNote[]): Promise<number> {
    await this.ensureSchema();
    const have = new Set<string>(
      (
        (await this.q(
          'SELECT seed_key FROM treehole_note WHERE is_seed = 1'
        )) as any[]
      ).map(r => String(r.seed_key))
    );
    let added = 0;
    for (const s of seeds) {
      if (have.has(s.key)) continue;
      const r = await this.q(
        `INSERT IGNORE INTO treehole_note
          (user_id, alias, mood, content, reply_mode, tag, question_id, want_iris, iris_reply, iris_at,
           is_seed, seed_key, seed_reacts, publish_at, created_at)
         VALUES ('seed', ?, ?, ?, ?, ?, ?, ?, ?, ${
           s.iris ? 'DATE_ADD(NOW(), INTERVAL ? MINUTE)' : 'NULL'
         },
           1, ?, ?, DATE_ADD(NOW(), INTERVAL ? MINUTE), DATE_ADD(NOW(), INTERVAL ? MINUTE))`,
        [
          aliasFor(`seed:${s.key}`),
          s.mood,
          s.content,
          s.mode,
          s.tag || null,
          s.q || null,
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
            s.followup.mood || s.mood,
            s.followup.text,
            noteId,
            `${s.key}:f`,
            s.offsetMin + s.followup.afterMin,
            s.offsetMin + s.followup.afterMin,
          ]
        );
      }
    }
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

  async checkin(userId: string, day: string, mood: Mood): Promise<void> {
    await this.ensureSchema();
    await this.q(
      'INSERT INTO treehole_checkin (user_id, day, mood) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE mood = VALUES(mood)',
      [userId, day, mood]
    );
  }

  async myCheckin(userId: string, day: string): Promise<Mood | null> {
    await this.ensureSchema();
    const rows = (await this.q(
      'SELECT mood FROM treehole_checkin WHERE user_id = ? AND day = ? LIMIT 1',
      [userId, day]
    )) as any[];
    return rows[0]?.mood || null;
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
    content: string;
    rawContent: string;
    replyMode: ReplyMode;
    visibility: 'public' | 'private';
    status: 'approved' | 'pending';
    risk: Risk;
    riskNote?: string;
    tag?: string | null;
    questionId?: string | null;
    parentId?: number | null;
    wantIris: boolean;
  }): Promise<number> {
    await this.ensureSchema();
    const r = await this.q(
      `INSERT INTO treehole_note
        (user_id, alias, mood, content, raw_content, reply_mode, visibility, status, risk, risk_note, tag, question_id,
         parent_id, want_iris, publish_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
      [
        p.userId,
        p.alias,
        p.mood,
        p.content,
        p.rawContent === p.content ? null : p.rawContent,
        p.replyMode,
        p.visibility,
        p.status,
        p.risk,
        p.riskNote ? p.riskNote.slice(0, 255) : null,
        p.tag || null,
        p.questionId || null,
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
    const [reacts, comments, followups, mine] = await Promise.all([
      this.reactionCounts(ids),
      this.commentCounts(ids),
      this.followupCounts(ids),
      this.myReactions(ids, viewerId),
    ]);
    return rows.map(r => {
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
        alias: r.alias,
        mood: r.mood,
        content: r.content,
        replyMode: r.reply_mode,
        tag: r.tag,
        question: questionById(r.question_id),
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
   * 信息流。tab：now 此刻 / question 今晚一问 / same 同病相怜（按心情）/ good 好消息。
   * 量小：取最近 300 张在内存里排序再分页，「此刻」用 rankFeed，其余按时间倒序。
   */
  async feed(p: {
    tab: 'now' | 'question' | 'same' | 'good';
    mood?: string;
    questionId?: string;
    viewerId?: string;
    offset?: number;
    limit?: number;
  }): Promise<{ items: NoteView[]; total: number; hasMore: boolean }> {
    await this.ensureSchema();
    const where = [PUBLIC_WHERE, 'parent_id IS NULL'];
    const params: any[] = [];
    if (p.tab === 'good') where.push("mood = 'good'");
    else if (p.tab === 'same' && p.mood) {
      where.push('mood = ?');
      params.push(p.mood);
    } else if (p.tab === 'question') {
      where.push('question_id = ?');
      params.push(p.questionId || '');
    }
    const rows = (await this.q(
      `SELECT ${NOTE_COLS} FROM treehole_note WHERE ${where.join(
        ' AND '
      )} ORDER BY publish_at DESC, id DESC LIMIT 300`,
      params
    )) as NoteRow[];
    let ordered = rows;
    if (p.tab === 'now' && rows.length) {
      const ids = rows.map(r => num(r.id));
      const [reacts, comments] = await Promise.all([
        this.reactionCounts(ids),
        this.commentCounts(ids, true),
      ]);
      const ranked = rankFeed(
        rows.map(r => {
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
            row: r,
          };
        })
      );
      ordered = ranked.map(x => x.row);
    }
    const offset = Math.max(0, Math.floor(p.offset || 0));
    const limit = Math.min(30, Math.max(1, Math.floor(p.limit || 12)));
    const page = ordered.slice(offset, offset + limit);
    return {
      items: await this.toViews(page, p.viewerId),
      total: ordered.length,
      hasMore: offset + limit < ordered.length,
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
      `SELECT id, user_id, alias, content, status, is_owner, is_admin, UNIX_TIMESTAMP(created_at) AS ts
       FROM treehole_comment
       WHERE note_id = ? AND created_at <= NOW() AND (status = 'approved' ${
         viewerId ? "OR (user_id = ? AND status = 'pending')" : ''
       })
       ORDER BY created_at ASC, id ASC LIMIT 200`,
      viewerId ? [id, viewerId] : [id]
    )) as any[];
    const comments: CommentView[] = cRows.map(c => {
      const mine = !!viewerId && String(c.user_id) === String(viewerId);
      return {
        id: num(c.id),
        alias: c.is_owner ? '洞主' : c.is_admin ? '树洞管理员' : c.alias,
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
    text: string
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
    moods: { day: string; mood: Mood }[];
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
      'SELECT day, mood FROM treehole_checkin WHERE user_id = ? AND created_at >= DATE_SUB(NOW(), INTERVAL 35 DAY) ORDER BY day ASC',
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
      moods: moods.map(m => ({ day: String(m.day), mood: m.mood })),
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
      `SELECT n.id, n.user_id, n.alias, n.mood, n.content, n.raw_content, n.status, n.risk, n.risk_note,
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
}
