import { createHash } from 'crypto';
import type { QueryFn } from '../../mcp/store';

/**
 * 文章划线 / 想法的社交层（赞、一层楼中楼回复、举报、仅自己可见与审核状态）。
 * 划线本身仍在 article_annotation（TypeORM 实体）里；这里的四张表由本模块唯一拥有，建表幂等，
 * 不改原表结构（原表 synchronize 关着，加列要走迁移）。
 *
 * user_id 是手机号，只在库里，任何对外视图都不带。
 */

export type LikeTarget = 'note' | 'reply';
export type ReplyStatus = 'approved' | 'held' | 'removed';

export interface ReplyRow {
  id: number;
  annotation_id: number;
  user_id: string;
  content: string;
  reply_to_id: number | null;
  reply_to_user: string | null;
  status: ReplyStatus;
  ts: number;
}

export interface FlagRow {
  annotation_id: number;
  private: number;
  status: ReplyStatus;
}

const num = (v: any) => Number(v) || 0;
const marks = (n: number) => new Array(n).fill('?').join(',');

/** 同一句话的归并键：去掉空白后的原文哈希（不同人选的同一句，前后多一个空格也算同一句） */
export function lineKey(text: string): string {
  const t = String(text || '').replace(/\s+/g, '');
  return createHash('md5').update(t).digest('hex').slice(0, 16);
}

export class AnnotationSocialStore {
  private schemaReady: Promise<void> | null = null;

  constructor(readonly q: QueryFn) {}

  ensureSchema(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = (async () => {
        await this.q(`CREATE TABLE IF NOT EXISTS annotation_like (
          id BIGINT AUTO_INCREMENT PRIMARY KEY,
          target_type VARCHAR(8) NOT NULL,
          target_id BIGINT NOT NULL,
          user_id VARCHAR(64) NOT NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE KEY uk_annotation_like (target_type, target_id, user_id),
          KEY idx_annotation_like_user (user_id, created_at)
        ) DEFAULT CHARSET=utf8mb4`);
        await this.q(`CREATE TABLE IF NOT EXISTS annotation_reply (
          id BIGINT AUTO_INCREMENT PRIMARY KEY,
          annotation_id BIGINT NOT NULL,
          user_id VARCHAR(64) NOT NULL,
          content TEXT NOT NULL,
          reply_to_id BIGINT NULL,
          reply_to_user VARCHAR(64) NULL,
          status VARCHAR(10) NOT NULL DEFAULT 'approved',
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          KEY idx_annotation_reply (annotation_id, status, id),
          KEY idx_annotation_reply_user (user_id, created_at)
        ) DEFAULT CHARSET=utf8mb4`);
        await this.q(`CREATE TABLE IF NOT EXISTS annotation_flag (
          annotation_id BIGINT NOT NULL PRIMARY KEY,
          private TINYINT NOT NULL DEFAULT 0,
          status VARCHAR(10) NOT NULL DEFAULT 'approved',
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        ) DEFAULT CHARSET=utf8mb4`);
        await this.q(`CREATE TABLE IF NOT EXISTS annotation_report (
          id BIGINT AUTO_INCREMENT PRIMARY KEY,
          target_type VARCHAR(8) NOT NULL,
          target_id BIGINT NOT NULL,
          user_id VARCHAR(64) NOT NULL,
          reason VARCHAR(200) NOT NULL DEFAULT '',
          handled TINYINT NOT NULL DEFAULT 0,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE KEY uk_annotation_report (target_type, target_id, user_id)
        ) DEFAULT CHARSET=utf8mb4`);
      })().catch(e => {
        this.schemaReady = null;
        throw e;
      });
    }
    return this.schemaReady;
  }

  // ---------- 仅自己可见 / 审核状态 ----------

  async setFlag(
    annotationId: number,
    flag: { private?: boolean; status?: ReplyStatus }
  ): Promise<void> {
    await this.ensureSchema();
    await this.q(
      `INSERT INTO annotation_flag (annotation_id, private, status) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE private = VALUES(private), status = VALUES(status), updated_at = NOW()`,
      [annotationId, flag.private ? 1 : 0, flag.status || 'approved']
    );
  }

  async flags(ids: number[]): Promise<Map<number, FlagRow>> {
    const out = new Map<number, FlagRow>();
    if (!ids.length) return out;
    await this.ensureSchema();
    const rows = (await this.q(
      `SELECT annotation_id, private, status FROM annotation_flag WHERE annotation_id IN (${marks(
        ids.length
      )})`,
      ids
    )) as any[];
    for (const r of rows)
      out.set(num(r.annotation_id), {
        annotation_id: num(r.annotation_id),
        private: num(r.private),
        status: r.status,
      });
    return out;
  }

  // ---------- 赞 ----------

  /** 点一下赞、再点取消；返回现在的状态和总数。first=这个人第一次赞它（取消再赞不再发消息） */
  async toggleLike(
    type: LikeTarget,
    id: number,
    userId: string
  ): Promise<{ liked: boolean; count: number; first: boolean }> {
    await this.ensureSchema();
    const had = (await this.q(
      'SELECT id FROM annotation_like WHERE target_type = ? AND target_id = ? AND user_id = ?',
      [type, id, userId]
    )) as any[];
    let liked: boolean;
    let first = false;
    if (had.length) {
      await this.q('DELETE FROM annotation_like WHERE id = ?', [had[0].id]);
      liked = false;
    } else {
      const r: any = await this.q(
        'INSERT IGNORE INTO annotation_like (target_type, target_id, user_id) VALUES (?, ?, ?)',
        [type, id, userId]
      );
      liked = true;
      first = num(r?.affectedRows ?? 1) > 0;
    }
    const c = (await this.q(
      'SELECT COUNT(*) n FROM annotation_like WHERE target_type = ? AND target_id = ?',
      [type, id]
    )) as any[];
    return { liked, count: num(c[0]?.n), first };
  }

  async likeStats(
    type: LikeTarget,
    ids: number[],
    viewer: string
  ): Promise<Map<number, { count: number; liked: boolean }>> {
    const out = new Map<number, { count: number; liked: boolean }>();
    if (!ids.length) return out;
    await this.ensureSchema();
    const rows = (await this.q(
      `SELECT target_id AS tid, COUNT(*) AS n, SUM(user_id = ?) AS mine FROM annotation_like
       WHERE target_type = ? AND target_id IN (${marks(
         ids.length
       )}) GROUP BY target_id`,
      [viewer || '', type, ...ids]
    )) as any[];
    for (const r of rows)
      out.set(num(r.tid), { count: num(r.n), liked: num(r.mine) > 0 });
    return out;
  }

  async likesToday(userId: string): Promise<number> {
    await this.ensureSchema();
    const rows = (await this.q(
      'SELECT COUNT(*) n FROM annotation_like WHERE user_id = ? AND created_at >= CURDATE()',
      [userId]
    )) as any[];
    return num(rows[0]?.n);
  }

  // ---------- 回复 ----------

  async addReply(r: {
    annotationId: number;
    userId: string;
    content: string;
    replyToId: number | null;
    replyToUser: string | null;
    status: ReplyStatus;
  }): Promise<number> {
    await this.ensureSchema();
    const res: any = await this.q(
      `INSERT INTO annotation_reply (annotation_id, user_id, content, reply_to_id, reply_to_user, status)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        r.annotationId,
        r.userId,
        r.content,
        r.replyToId,
        r.replyToUser,
        r.status,
      ]
    );
    return num(res?.insertId);
  }

  async reply(id: number): Promise<ReplyRow | null> {
    await this.ensureSchema();
    const rows = (await this.q(
      `SELECT id, annotation_id, user_id, content, reply_to_id, reply_to_user, status,
              UNIX_TIMESTAMP(created_at) AS ts FROM annotation_reply WHERE id = ?`,
      [id]
    )) as any[];
    return rows[0] ? toReply(rows[0]) : null;
  }

  /** 一条想法下的回复：公开的 + 本人自己还在审的 */
  async replies(annotationId: number, viewer: string): Promise<ReplyRow[]> {
    await this.ensureSchema();
    const rows = (await this.q(
      `SELECT id, annotation_id, user_id, content, reply_to_id, reply_to_user, status,
              UNIX_TIMESTAMP(created_at) AS ts FROM annotation_reply
       WHERE annotation_id = ? AND (status = 'approved' OR (status = 'held' AND user_id = ?))
       ORDER BY id ASC LIMIT 200`,
      [annotationId, viewer || '']
    )) as any[];
    return rows.map(toReply);
  }

  async replyCounts(ids: number[]): Promise<Map<number, number>> {
    const out = new Map<number, number>();
    if (!ids.length) return out;
    await this.ensureSchema();
    const rows = (await this.q(
      `SELECT annotation_id AS aid, COUNT(*) AS n FROM annotation_reply
       WHERE status = 'approved' AND annotation_id IN (${marks(
         ids.length
       )}) GROUP BY annotation_id`,
      ids
    )) as any[];
    for (const r of rows) out.set(num(r.aid), num(r.n));
    return out;
  }

  async removeReply(id: number): Promise<void> {
    await this.setReplyStatus(id, 'removed');
  }

  async setReplyStatus(id: number, status: ReplyStatus): Promise<void> {
    await this.ensureSchema();
    await this.q('UPDATE annotation_reply SET status = ? WHERE id = ?', [
      status,
      id,
    ]);
  }

  /** 想法被删时一并清掉它的回复和赞（举报记录留着给人工看） */
  async purgeAnnotation(annotationId: number): Promise<void> {
    await this.ensureSchema();
    const rids = (
      (await this.q('SELECT id FROM annotation_reply WHERE annotation_id = ?', [
        annotationId,
      ])) as any[]
    ).map(r => num(r.id));
    await this.q(
      "DELETE FROM annotation_like WHERE target_type = 'note' AND target_id = ?",
      [annotationId]
    );
    if (rids.length)
      await this.q(
        `DELETE FROM annotation_like WHERE target_type = 'reply' AND target_id IN (${marks(
          rids.length
        )})`,
        rids
      );
    await this.q(
      "UPDATE annotation_reply SET status = 'removed' WHERE annotation_id = ?",
      [annotationId]
    );
    await this.q('DELETE FROM annotation_flag WHERE annotation_id = ?', [
      annotationId,
    ]);
  }

  /** 今天写了多少条（想法 + 回复一起算） */
  async writesToday(userId: string): Promise<number> {
    await this.ensureSchema();
    const rows = (await this.q(
      `SELECT (SELECT COUNT(*) FROM annotation_reply WHERE user_id = ? AND created_at >= CURDATE())
            + (SELECT COUNT(*) FROM article_annotation WHERE userId = ? AND type = 'note' AND createTime >= CURDATE()) AS n`,
      [userId, userId]
    )) as any[];
    return num(rows[0]?.n);
  }

  // ---------- 举报 ----------

  /** 同一人对同一条只记一次；返回这条现在一共被几个人举报 */
  async report(
    type: LikeTarget,
    id: number,
    userId: string,
    reason: string
  ): Promise<number> {
    await this.ensureSchema();
    await this.q(
      'INSERT IGNORE INTO annotation_report (target_type, target_id, user_id, reason) VALUES (?, ?, ?, ?)',
      [type, id, userId, reason.slice(0, 200)]
    );
    const rows = (await this.q(
      'SELECT COUNT(*) n FROM annotation_report WHERE target_type = ? AND target_id = ? AND handled = 0',
      [type, id]
    )) as any[];
    return num(rows[0]?.n);
  }
}

function toReply(r: any): ReplyRow {
  return {
    id: num(r.id),
    annotation_id: num(r.annotation_id),
    user_id: String(r.user_id),
    content: r.content,
    reply_to_id: r.reply_to_id == null ? null : num(r.reply_to_id),
    reply_to_user: r.reply_to_user == null ? null : String(r.reply_to_user),
    status: r.status,
    ts: num(r.ts),
  };
}
