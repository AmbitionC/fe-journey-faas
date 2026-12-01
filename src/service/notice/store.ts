import type { QueryFn } from '../../mcp/store';
import {
  KINDS,
  MuteKey,
  NOTICE_CATEGORIES,
  NoticeCategory,
  SOURCE_LABEL,
  cleanMuted,
  mutedKinds,
  renderTitle,
} from './render';

/**
 * 消息中心存储（主库，两张表由本模块唯一拥有，建表幂等）。
 *
 * - user_id 是登录账号（手机号），只在库里，任何对外视图都不带。
 * - 合并：同一接收人、同一合并键、还没读的，再来一次就计数 +1、刷新时间和摘要，不新增一条。
 * - 保留 90 天，写入时顺手清理（概率触发，不额外起定时任务）。
 */

export interface PushInput {
  userId: string;
  kind: string;
  /** 合并键（同一条想法、同一张纸条……）；不合并的 kind 可不填 */
  groupKey?: string;
  /** 最近一位操作人的昵称；树洞永远留空（匿名） */
  actorName?: string;
  /** 最近一位操作人的公开主页 slug；没公开就留空 */
  actorSlug?: string;
  /** 单条时的原句 */
  text?: string;
  /** 被回应的那句原话 / 回复内容 */
  excerpt?: string;
  link?: string;
}

export interface NoticeView {
  id: number;
  kind: string;
  category: NoticeCategory;
  source: string;
  sourceLabel: string;
  title: string;
  excerpt: string;
  actorName: string;
  actorSlug: string;
  count: number;
  link: string;
  time: number;
  read: boolean;
}

export type UnreadCounts = Record<NoticeCategory, number> & { total: number };

const RETAIN_DAYS = 90;
const num = (v: any) => Number(v) || 0;

export class NoticeStore {
  private schemaReady: Promise<void> | null = null;

  constructor(private q: QueryFn) {}

  ensureSchema(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = (async () => {
        await this.q(`CREATE TABLE IF NOT EXISTS user_notice (
          id BIGINT AUTO_INCREMENT PRIMARY KEY,
          user_id VARCHAR(64) NOT NULL,
          category VARCHAR(10) NOT NULL,
          kind VARCHAR(24) NOT NULL,
          group_key VARCHAR(120) NULL,
          actor_name VARCHAR(60) NOT NULL DEFAULT '',
          actor_slug VARCHAR(40) NOT NULL DEFAULT '',
          cnt INT NOT NULL DEFAULT 1,
          text VARCHAR(200) NOT NULL DEFAULT '',
          excerpt VARCHAR(200) NOT NULL DEFAULT '',
          link VARCHAR(255) NOT NULL DEFAULT '',
          read_at DATETIME NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          KEY idx_notice_user_time (user_id, updated_at),
          KEY idx_notice_user_unread (user_id, read_at),
          KEY idx_notice_group (user_id, group_key, read_at)
        ) DEFAULT CHARSET=utf8mb4`);
        await this.q(`CREATE TABLE IF NOT EXISTS user_notice_setting (
          user_id VARCHAR(64) NOT NULL PRIMARY KEY,
          muted VARCHAR(200) NOT NULL DEFAULT '[]',
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        ) DEFAULT CHARSET=utf8mb4`);
      })().catch(e => {
        this.schemaReady = null;
        throw e;
      });
    }
    return this.schemaReady;
  }

  async push(p: PushInput): Promise<void> {
    const def = KINDS[p.kind];
    if (!p.userId || !def) return;
    await this.ensureSchema();
    const text = (p.text || '').slice(0, 200);
    const excerpt = (p.excerpt || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    const actorName = (p.actorName || '').slice(0, 60);
    const actorSlug = (p.actorSlug || '').slice(0, 40);
    const link = (p.link || '').slice(0, 255);
    const groupKey = p.groupKey ? p.groupKey.slice(0, 120) : null;
    if (def.merge && groupKey) {
      const had = (await this.q(
        'SELECT id FROM user_notice WHERE user_id = ? AND group_key = ? AND read_at IS NULL ORDER BY id DESC LIMIT 1',
        [p.userId, groupKey]
      )) as any[];
      if (had.length) {
        await this.q(
          `UPDATE user_notice SET cnt = cnt + 1, actor_name = ?, actor_slug = ?, text = ?,
           excerpt = IF(? = '', excerpt, ?), link = IF(? = '', link, ?), updated_at = NOW() WHERE id = ?`,
          [actorName, actorSlug, text, excerpt, excerpt, link, link, had[0].id]
        );
        return;
      }
    }
    await this.q(
      `INSERT INTO user_notice (user_id, category, kind, group_key, actor_name, actor_slug, text, excerpt, link)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        p.userId,
        def.category,
        p.kind,
        groupKey,
        actorName,
        actorSlug,
        text,
        excerpt,
        link,
      ]
    );
    if (Math.random() < 0.02) await this.prune().catch(() => undefined);
  }

  /** 搬历史数据用：原样写入一条（保留原来的次数和时间），不走合并 */
  async insertRaw(p: {
    userId: string;
    kind: string;
    groupKey: string;
    cnt: number;
    text: string;
    excerpt: string;
    link: string;
    updatedAt: Date | string;
  }): Promise<void> {
    const def = KINDS[p.kind];
    if (!def) return;
    await this.ensureSchema();
    await this.q(
      `INSERT INTO user_notice (user_id, category, kind, group_key, cnt, text, excerpt, link, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        p.userId,
        def.category,
        p.kind,
        p.groupKey,
        Math.max(1, p.cnt),
        p.text.slice(0, 200),
        p.excerpt.replace(/\s+/g, ' ').trim().slice(0, 200),
        p.link,
        p.updatedAt,
        p.updatedAt,
      ]
    );
  }

  /** 撤回：被删除 / 下架的内容产生的消息一起删掉（按合并键前缀） */
  async retract(groupKeyPrefix: string): Promise<void> {
    if (!groupKeyPrefix) return;
    await this.ensureSchema();
    await this.q('DELETE FROM user_notice WHERE group_key LIKE ?', [
      groupKeyPrefix.replace(/[%_]/g, m => '\\' + m) + '%',
    ]);
  }

  async exists(userId: string, groupKey: string): Promise<boolean> {
    await this.ensureSchema();
    const rows = (await this.q(
      'SELECT id FROM user_notice WHERE user_id = ? AND group_key = ? LIMIT 1',
      [userId, groupKey]
    )) as any[];
    return rows.length > 0;
  }

  async prune(): Promise<void> {
    await this.q(
      `DELETE FROM user_notice WHERE updated_at < DATE_SUB(NOW(), INTERVAL ${RETAIN_DAYS} DAY)`
    );
  }

  async muted(userId: string): Promise<MuteKey[]> {
    await this.ensureSchema();
    const rows = (await this.q(
      'SELECT muted FROM user_notice_setting WHERE user_id = ?',
      [userId]
    )) as any[];
    try {
      return cleanMuted(JSON.parse(rows[0]?.muted || '[]'));
    } catch {
      return [];
    }
  }

  async setMuted(userId: string, muted: MuteKey[]): Promise<MuteKey[]> {
    await this.ensureSchema();
    const clean = cleanMuted(muted);
    await this.q(
      `INSERT INTO user_notice_setting (user_id, muted) VALUES (?, ?)
       ON DUPLICATE KEY UPDATE muted = VALUES(muted), updated_at = NOW()`,
      [userId, JSON.stringify(clean)]
    );
    return clean;
  }

  /** 各分类未读数；被静音的不算 */
  async unread(userId: string): Promise<UnreadCounts> {
    await this.ensureSchema();
    const skip = mutedKinds(await this.muted(userId));
    const rows = (await this.q(
      `SELECT category AS cat, COUNT(*) AS n FROM user_notice
       WHERE user_id = ? AND read_at IS NULL${
         skip.length
           ? ` AND kind NOT IN (${skip.map(() => '?').join(',')})`
           : ''
       } GROUP BY category`,
      [userId, ...skip]
    )) as any[];
    const out = { reply: 0, like: 0, system: 0, total: 0 } as UnreadCounts;
    for (const r of rows) {
      if ((NOTICE_CATEGORIES as string[]).includes(r.cat)) {
        out[r.cat as NoticeCategory] = num(r.n);
        out.total += num(r.n);
      }
    }
    return out;
  }

  async list(
    userId: string,
    opts: { category?: NoticeCategory | 'all'; offset?: number; limit?: number }
  ): Promise<{ items: NoticeView[]; hasMore: boolean }> {
    await this.ensureSchema();
    const limit = Math.min(Math.max(num(opts.limit) || 20, 1), 50);
    const params: any[] = [userId];
    let where = 'user_id = ?';
    if (opts.category && opts.category !== 'all') {
      where += ' AND category = ?';
      params.push(opts.category);
    }
    const offset = Math.min(Math.max(num(opts.offset), 0), 1000);
    const rows = (await this.q(
      `SELECT id, kind, category, actor_name, actor_slug, cnt, text, excerpt, link,
              UNIX_TIMESTAMP(updated_at) AS ts, read_at
       FROM user_notice WHERE ${where} ORDER BY updated_at DESC, id DESC LIMIT ${
        limit + 1
      } OFFSET ${offset}`,
      params
    )) as any[];
    const items = rows.slice(0, limit).map(r => toView(r));
    return { items, hasMore: rows.length > limit };
  }

  /** 标已读：指定 id / 某一分类 / 全部 */
  async markRead(
    userId: string,
    opts: { ids?: number[]; category?: NoticeCategory | 'all' }
  ): Promise<void> {
    await this.ensureSchema();
    const ids = (opts.ids || []).map(num).filter(Boolean).slice(0, 100);
    if (ids.length) {
      await this.q(
        `UPDATE user_notice SET read_at = NOW() WHERE user_id = ? AND read_at IS NULL AND id IN (${ids
          .map(() => '?')
          .join(',')})`,
        [userId, ...ids]
      );
      return;
    }
    if (opts.category && opts.category !== 'all') {
      await this.q(
        'UPDATE user_notice SET read_at = NOW() WHERE user_id = ? AND read_at IS NULL AND category = ?',
        [userId, opts.category]
      );
      return;
    }
    await this.q(
      'UPDATE user_notice SET read_at = NOW() WHERE user_id = ? AND read_at IS NULL',
      [userId]
    );
  }

  async markReadWhereKindPrefix(userId: string, prefix: string): Promise<void> {
    await this.ensureSchema();
    await this.q(
      'UPDATE user_notice SET read_at = NOW() WHERE user_id = ? AND read_at IS NULL AND kind LIKE ?',
      [userId, prefix.replace(/[%_]/g, m => '\\' + m) + '%']
    );
  }

  /** 按跳转地址标已读：用户从别处（如树洞详情页）看过了，铃铛里的同一条也算读过 */
  async markReadByLink(userId: string, link: string): Promise<void> {
    if (!link) return;
    await this.ensureSchema();
    await this.q(
      'UPDATE user_notice SET read_at = NOW() WHERE user_id = ? AND read_at IS NULL AND link = ?',
      [userId, link]
    );
  }
}

export function toView(r: any): NoticeView {
  const def = KINDS[r.kind];
  const source = def?.source || 'system';
  return {
    id: num(r.id),
    kind: r.kind,
    category: (def?.category || r.category) as NoticeCategory,
    source,
    sourceLabel: (SOURCE_LABEL as any)[source] || '',
    title: renderTitle({
      kind: r.kind,
      cnt: num(r.cnt),
      actor_name: r.actor_name || '',
      text: r.text || '',
    }),
    excerpt: r.excerpt || '',
    // 树洞永远匿名：即使库里误写了昵称也不往外给
    actorName: source === 'treehole' ? '' : r.actor_name || '',
    actorSlug: source === 'treehole' ? '' : r.actor_slug || '',
    count: Math.max(1, num(r.cnt)),
    link: r.link || '',
    time: num(r.ts),
    read: !!r.read_at,
  };
}
