import { createHash, randomBytes } from 'crypto';
import { Provide } from '@midwayjs/core';
import { InjectDataSource } from '@midwayjs/typeorm';
import { DataSource } from 'typeorm';
import { nanoid } from 'nanoid';
import {
  XhsChannel,
  XhsPost,
  XhsPostImage,
  XhsPostStatus,
  XhsSlide,
  XhsSourceType,
  XhsTopic,
  XhsTopicStatus,
  cleanAltTitles,
  cleanImages,
  cleanTags,
  normalizeChannel,
  normalizePostStatus,
  normalizeTopicStatus,
} from './types';

function parseJson<T>(raw: unknown, fallback: T): T {
  if (raw == null) return fallback;
  if (typeof raw === 'object') return raw as T;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

function isoStr(v: unknown): string {
  if (!v) return new Date().toISOString();
  if (v instanceof Date) return v.toISOString();
  return String(v);
}

function mapTopic(row: any): XhsTopic {
  return {
    id: String(row.id),
    sourceId: String(row.source_id),
    platform: String(row.platform || 'nowcoder'),
    url: String(row.url || ''),
    title: String(row.title || ''),
    excerpt: String(row.excerpt || ''),
    heat: Number(row.heat || 0),
    views: Number(row.views || 0),
    comments: Number(row.comments || 0),
    publishedAt: row.published_at ? String(row.published_at) : null,
    fetchedAt: String(row.fetched_at || ''),
    status: normalizeTopicStatus(row.status),
    angleNote: String(row.angle_note || ''),
    postId: row.post_id ? String(row.post_id) : null,
    createdAt: isoStr(row.created_at),
    updatedAt: isoStr(row.updated_at),
  };
}

function mapPost(row: any): XhsPost {
  return {
    id: String(row.id),
    channel: normalizeChannel(row.channel),
    status: normalizePostStatus(row.status),
    style: String(row.style || ''),
    title: String(row.title || ''),
    altTitles: parseJson<string[]>(row.alt_titles, []),
    body: String(row.body || ''),
    tags: parseJson<string[]>(row.tags, []),
    images: cleanImages(parseJson<XhsPostImage[]>(row.images, [])),
    slides: parseJson<XhsSlide[]>(row.slides, []),
    sourceType: (row.source_type || 'manual') as XhsSourceType,
    sourceKey: row.source_key ? String(row.source_key) : null,
    sourceMeta: parseJson<Record<string, any> | null>(row.source_meta, null),
    publishedAt: row.published_at ? String(row.published_at) : null,
    publishNote: String(row.publish_note || ''),
    createdAt: isoStr(row.created_at),
    updatedAt: isoStr(row.updated_at),
  };
}

export interface UpsertTopicInput {
  sourceId: string;
  platform?: string;
  url: string;
  title: string;
  excerpt: string;
  heat?: number;
  views?: number;
  comments?: number;
  publishedAt?: string | null;
  fetchedAt?: string;
  angleNote?: string;
}

export interface SavePostInput {
  id?: string;
  channel: XhsChannel;
  status?: XhsPostStatus;
  style?: string;
  title: string;
  altTitles?: string[];
  body: string;
  tags: string[];
  images?: XhsPostImage[];
  slides: XhsSlide[];
  sourceType?: XhsSourceType;
  sourceKey?: string | null;
  sourceMeta?: Record<string, any> | null;
  publishNote?: string;
}

@Provide()
export class XhsOpsStore {
  @InjectDataSource()
  db: DataSource;

  private schemaReady: Promise<void> | null = null;

  private async q(sql: string, params: unknown[] = []): Promise<any> {
    const runner = this.db.createQueryRunner();
    try {
      const conn = await runner.connect();
      const [rows] = await conn.promise().execute(sql, params);
      return rows;
    } finally {
      await runner.release();
    }
  }

  async ensureSchema(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = (async () => {
        await this.q(`CREATE TABLE IF NOT EXISTS xhs_ops_topic (
          id VARCHAR(36) PRIMARY KEY,
          source_id VARCHAR(64) NOT NULL,
          platform VARCHAR(24) NOT NULL DEFAULT 'nowcoder',
          url VARCHAR(255) NOT NULL,
          title VARCHAR(200) NOT NULL,
          excerpt TEXT NOT NULL,
          heat INT NOT NULL DEFAULT 0,
          views INT NOT NULL DEFAULT 0,
          comments INT NOT NULL DEFAULT 0,
          published_at VARCHAR(32) NULL,
          fetched_at VARCHAR(32) NOT NULL,
          status VARCHAR(16) NOT NULL DEFAULT 'pending',
          angle_note VARCHAR(500) NOT NULL DEFAULT '',
          post_id VARCHAR(36) NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uk_source_id (source_id),
          KEY idx_status_heat (status, heat)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

        await this.q(`CREATE TABLE IF NOT EXISTS xhs_ops_post (
          id VARCHAR(36) PRIMARY KEY,
          channel VARCHAR(16) NOT NULL,
          status VARCHAR(16) NOT NULL DEFAULT 'draft',
          style VARCHAR(40) NOT NULL DEFAULT '',
          title VARCHAR(60) NOT NULL,
          alt_titles JSON NOT NULL,
          body TEXT NOT NULL,
          tags JSON NOT NULL,
          images LONGTEXT NULL,
          slides JSON NOT NULL,
          source_type VARCHAR(24) NOT NULL DEFAULT 'manual',
          source_key VARCHAR(160) NULL,
          source_meta JSON NULL,
          published_at VARCHAR(32) NULL,
          publish_note VARCHAR(500) NOT NULL DEFAULT '',
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          KEY idx_status_updated (status, updated_at),
          KEY idx_source (source_type, source_key)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

        // 幂等补列：升级已有线上 xhs_ops_post 表，支持真实 OSS 配图数组与写作风格标签
        for (const ddl of [
          "ALTER TABLE xhs_ops_post ADD COLUMN style VARCHAR(40) NOT NULL DEFAULT '' AFTER status",
          'ALTER TABLE xhs_ops_post ADD COLUMN images LONGTEXT NULL AFTER tags',
        ]) {
          try {
            await this.q(ddl);
          } catch (e: any) {
            if (
              e?.errno !== 1060 &&
              !String(e?.message || '').includes('Duplicate column')
            ) {
              throw e;
            }
          }
        }

        // 本机运行器作用域令牌表（仅存 SHA-256 哈希，不碰 FC s.yaml 环境变量）
        await this.q(`CREATE TABLE IF NOT EXISTS xhs_ops_runner_token (
          id VARCHAR(36) PRIMARY KEY,
          token_hash CHAR(64) NOT NULL,
          label VARCHAR(64) NOT NULL DEFAULT 'local-mac',
          revoked TINYINT(1) NOT NULL DEFAULT 0,
          last_used_at VARCHAR(32) NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE KEY uk_token_hash (token_hash),
          KEY idx_revoked_created (revoked, created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      })().catch(err => {
        this.schemaReady = null;
        throw err;
      });
    }
    await this.schemaReady;
  }

  async overview(): Promise<{
    draftCount: number;
    publishedCount: number;
    pendingTopics: number;
    usedTopics: number;
  }> {
    await this.ensureSchema();
    const [posts, topics] = await Promise.all([
      this.q('SELECT status, COUNT(*) AS c FROM xhs_ops_post GROUP BY status'),
      this.q('SELECT status, COUNT(*) AS c FROM xhs_ops_topic GROUP BY status'),
    ]);
    const pMap = new Map<string, number>(
      (posts || []).map((r: any) => [String(r.status), Number(r.c || 0)])
    );
    const tMap = new Map<string, number>(
      (topics || []).map((r: any) => [String(r.status), Number(r.c || 0)])
    );
    return {
      draftCount: pMap.get('draft') || 0,
      publishedCount: pMap.get('published') || 0,
      pendingTopics: tMap.get('pending') || 0,
      usedTopics: tMap.get('used') || 0,
    };
  }

  async listTopics(
    opts: {
      status?: string;
      q?: string;
      limit?: number;
    } = {}
  ): Promise<XhsTopic[]> {
    await this.ensureSchema();
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.status && ['pending', 'used', 'ignored'].includes(opts.status)) {
      where.push('status = ?');
      params.push(opts.status);
    }
    if (opts.q && opts.q.trim()) {
      const like = `%${opts.q.trim()}%`;
      where.push('(title LIKE ? OR excerpt LIKE ? OR angle_note LIKE ?)');
      params.push(like, like, like);
    }
    const limit = Math.min(Math.max(Number(opts.limit) || 60, 1), 200);
    const rows = await this.q(
      `SELECT * FROM xhs_ops_topic ${
        where.length ? 'WHERE ' + where.join(' AND ') : ''
      } ORDER BY FIELD(status, 'pending', 'used', 'ignored'), fetched_at DESC, heat DESC LIMIT ${limit}`,
      params
    );
    return (rows || []).map(mapTopic);
  }

  async getTopic(id: string): Promise<XhsTopic | null> {
    await this.ensureSchema();
    const rows = await this.q(
      'SELECT * FROM xhs_ops_topic WHERE id = ? LIMIT 1',
      [id]
    );
    return rows?.[0] ? mapTopic(rows[0]) : null;
  }

  async upsertTopics(
    items: UpsertTopicInput[]
  ): Promise<{ inserted: number; updated: number; total: number }> {
    await this.ensureSchema();
    let inserted = 0;
    let updated = 0;
    for (const item of items) {
      const now = item.fetchedAt || new Date().toISOString();
      const existing = await this.q(
        'SELECT id, status FROM xhs_ops_topic WHERE source_id = ? LIMIT 1',
        [item.sourceId]
      );
      if (existing?.[0]) {
        await this.q(
          `UPDATE xhs_ops_topic
             SET title = ?, excerpt = ?, heat = GREATEST(heat, ?), views = GREATEST(views, ?),
                 comments = GREATEST(comments, ?), fetched_at = ?
           WHERE id = ?`,
          [
            item.title.slice(0, 200),
            item.excerpt.slice(0, 4000),
            Number(item.heat || 0),
            Number(item.views || 0),
            Number(item.comments || 0),
            now,
            existing[0].id,
          ]
        );
        updated++;
      } else {
        await this.q(
          `INSERT INTO xhs_ops_topic
            (id, source_id, platform, url, title, excerpt, heat, views, comments, published_at, fetched_at, status, angle_note)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending',?)`,
          [
            nanoid(12),
            item.sourceId.slice(0, 64),
            (item.platform || 'nowcoder').slice(0, 24),
            item.url.slice(0, 255),
            item.title.slice(0, 200),
            item.excerpt.slice(0, 4000),
            Number(item.heat || 0),
            Number(item.views || 0),
            Number(item.comments || 0),
            item.publishedAt || null,
            now,
            (item.angleNote || '').slice(0, 500),
          ]
        );
        inserted++;
      }
    }
    return { inserted, updated, total: items.length };
  }

  async updateTopic(
    id: string,
    patch: {
      status?: XhsTopicStatus;
      angleNote?: string;
      postId?: string | null;
    }
  ): Promise<XhsTopic | null> {
    await this.ensureSchema();
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.status !== undefined) {
      sets.push('status = ?');
      params.push(normalizeTopicStatus(patch.status));
    }
    if (patch.angleNote !== undefined) {
      sets.push('angle_note = ?');
      params.push(String(patch.angleNote).slice(0, 500));
    }
    if (patch.postId !== undefined) {
      sets.push('post_id = ?');
      params.push(patch.postId);
    }
    if (!sets.length) return this.getTopic(id);
    params.push(id);
    await this.q(
      `UPDATE xhs_ops_topic SET ${sets.join(', ')} WHERE id = ?`,
      params
    );
    return this.getTopic(id);
  }

  async deleteTopic(id: string): Promise<void> {
    await this.ensureSchema();
    await this.q('DELETE FROM xhs_ops_topic WHERE id = ?', [id]);
  }

  async listPosts(
    opts: {
      status?: string;
      channel?: string;
      q?: string;
      limit?: number;
    } = {}
  ): Promise<XhsPost[]> {
    await this.ensureSchema();
    const where: string[] = [];
    const params: unknown[] = [];
    if (
      opts.status &&
      ['draft', 'published', 'archived'].includes(opts.status)
    ) {
      where.push('status = ?');
      params.push(opts.status);
    } else if (!opts.status) {
      where.push("status != 'archived'");
    }
    if (
      opts.channel &&
      ['interview', 'opinion', 'guide'].includes(opts.channel)
    ) {
      where.push('channel = ?');
      params.push(opts.channel);
    }
    if (opts.q && opts.q.trim()) {
      const like = `%${opts.q.trim()}%`;
      where.push('(title LIKE ? OR body LIKE ?)');
      params.push(like, like);
    }
    const limit = Math.min(Math.max(Number(opts.limit) || 50, 1), 200);
    const rows = await this.q(
      `SELECT * FROM xhs_ops_post ${
        where.length ? 'WHERE ' + where.join(' AND ') : ''
      } ORDER BY updated_at DESC LIMIT ${limit}`,
      params
    );
    return (rows || []).map(mapPost);
  }

  async getPost(id: string): Promise<XhsPost | null> {
    await this.ensureSchema();
    const rows = await this.q(
      'SELECT * FROM xhs_ops_post WHERE id = ? LIMIT 1',
      [id]
    );
    return rows?.[0] ? mapPost(rows[0]) : null;
  }

  async savePost(input: SavePostInput): Promise<XhsPost> {
    await this.ensureSchema();
    const title = String(input.title || '')
      .trim()
      .slice(0, 60);
    const altTitles = cleanAltTitles(input.altTitles, title);
    const tags = cleanTags(input.tags);
    const images = cleanImages(input.images);
    const slides = Array.isArray(input.slides) ? input.slides : [];
    const channel = normalizeChannel(input.channel);
    const style = String(input.style || '')
      .trim()
      .slice(0, 40);

    if (input.id) {
      const existing = await this.getPost(input.id);
      if (existing) {
        const nextImages =
          input.images !== undefined ? images : existing.images;
        const nextStyle = input.style !== undefined ? style : existing.style;
        await this.q(
          `UPDATE xhs_ops_post
             SET channel = ?, style = ?, title = ?, alt_titles = ?, body = ?, tags = ?, images = ?, slides = ?,
                 publish_note = COALESCE(?, publish_note)
           WHERE id = ?`,
          [
            channel,
            nextStyle,
            title,
            JSON.stringify(altTitles),
            String(input.body || ''),
            JSON.stringify(tags),
            JSON.stringify(nextImages),
            JSON.stringify(slides),
            input.publishNote !== undefined
              ? String(input.publishNote).slice(0, 500)
              : null,
            input.id,
          ]
        );
        return (await this.getPost(input.id))!;
      }
    }

    const id = input.id || nanoid(12);
    const status = normalizePostStatus(input.status || 'draft');
    await this.q(
      `INSERT INTO xhs_ops_post
        (id, channel, status, style, title, alt_titles, body, tags, images, slides, source_type, source_key, source_meta, publish_note)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        id,
        channel,
        status,
        style,
        title,
        JSON.stringify(altTitles),
        String(input.body || ''),
        JSON.stringify(tags),
        JSON.stringify(images),
        JSON.stringify(slides),
        input.sourceType || 'manual',
        input.sourceKey || null,
        input.sourceMeta ? JSON.stringify(input.sourceMeta) : null,
        String(input.publishNote || '').slice(0, 500),
      ]
    );
    return (await this.getPost(id))!;
  }

  async updatePostStatus(
    id: string,
    status: XhsPostStatus,
    publishNote?: string
  ): Promise<XhsPost | null> {
    await this.ensureSchema();
    const next = normalizePostStatus(status);
    const publishedAt = next === 'published' ? new Date().toISOString() : null;
    await this.q(
      `UPDATE xhs_ops_post
         SET status = ?,
             published_at = CASE WHEN ? = 'published' THEN COALESCE(published_at, ?) ELSE NULL END,
             publish_note = COALESCE(?, publish_note)
       WHERE id = ?`,
      [
        next,
        next,
        publishedAt,
        publishNote !== undefined ? String(publishNote).slice(0, 500) : null,
        id,
      ]
    );
    return this.getPost(id);
  }

  async deletePost(id: string): Promise<void> {
    await this.ensureSchema();
    await this.q(
      'UPDATE xhs_ops_topic SET post_id = NULL, status = "pending" WHERE post_id = ?',
      [id]
    );
    await this.q('DELETE FROM xhs_ops_post WHERE id = ?', [id]);
  }

  async usedInterviewKeys(): Promise<
    Map<string, { postId: string; status: XhsPostStatus }>
  > {
    await this.ensureSchema();
    const rows = await this.q(
      `SELECT id, source_key, status FROM xhs_ops_post
       WHERE source_type = 'interview_article' AND source_key IS NOT NULL AND status != 'archived'
       ORDER BY updated_at DESC`
    );
    const map = new Map<string, { postId: string; status: XhsPostStatus }>();
    for (const r of rows || []) {
      const k = String(r.source_key);
      if (!map.has(k)) {
        map.set(k, {
          postId: String(r.id),
          status: normalizePostStatus(r.status),
        });
      }
    }
    return map;
  }

  async countCreatedOnBeijingDay(
    day: string,
    channel: XhsChannel
  ): Promise<number> {
    await this.ensureSchema();
    // created_at stored in DB local/UTC; use source_meta->>'$.cronDay' for exact Beijing day idempotency
    const rows = await this.q(
      `SELECT COUNT(*) AS c FROM xhs_ops_post
       WHERE channel = ? AND status != 'archived'
         AND (JSON_UNQUOTE(JSON_EXTRACT(source_meta, '$.cronDay')) = ?
              OR DATE(CONVERT_TZ(created_at, '+00:00', '+08:00')) = ?)`,
      [channel, day, day]
    );
    return Number(rows?.[0]?.c || 0);
  }

  /** 签发仅供本机小红书运行器使用的作用域令牌（xrt_ 前缀，仅存 SHA-256 哈希，自动吊销旧令牌） */
  async issueRunnerToken(
    label = 'local-mac'
  ): Promise<{ token: string; prefix: string; createdAt: string }> {
    await this.ensureSchema();
    const token = `xrt_${randomBytes(24).toString('hex')}`;
    const hash = createHash('sha256').update(token).digest('hex');
    await this.q(
      'UPDATE xhs_ops_runner_token SET revoked = 1 WHERE revoked = 0'
    );
    await this.q(
      'INSERT INTO xhs_ops_runner_token (id, token_hash, label, revoked) VALUES (?, ?, ?, 0)',
      [nanoid(12), hash, String(label || 'local-mac').slice(0, 64)]
    );
    return {
      token,
      prefix: token.slice(0, 10),
      createdAt: new Date().toISOString(),
    };
  }

  async verifyRunnerToken(rawToken: string): Promise<boolean> {
    if (!rawToken || !rawToken.startsWith('xrt_') || rawToken.length < 24) {
      return false;
    }
    await this.ensureSchema();
    const hash = createHash('sha256').update(rawToken).digest('hex');
    const rows = await this.q(
      'SELECT id FROM xhs_ops_runner_token WHERE token_hash = ? AND revoked = 0 LIMIT 1',
      [hash]
    );
    if (!rows?.[0]?.id) return false;
    await this.q(
      'UPDATE xhs_ops_runner_token SET last_used_at = ? WHERE id = ?',
      [new Date().toISOString(), rows[0].id]
    ).catch(() => {});
    return true;
  }

  async runnerTokenStatus(): Promise<{
    configured: boolean;
    activeCount: number;
    lastUsedAt: string | null;
    createdAt: string | null;
  }> {
    await this.ensureSchema();
    const rows = await this.q(
      'SELECT last_used_at, created_at FROM xhs_ops_runner_token WHERE revoked = 0 ORDER BY created_at DESC'
    );
    const list = rows || [];
    return {
      configured: list.length > 0,
      activeCount: list.length,
      lastUsedAt: list[0]?.last_used_at ? String(list[0].last_used_at) : null,
      createdAt: list[0]?.created_at ? isoStr(list[0].created_at) : null,
    };
  }
}
