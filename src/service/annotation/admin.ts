import type { QueryFn } from '../../mcp/store';
import { publicNickName } from '../../common/leaderboard';

/**
 * 管理后台（front-end-journey-manager 的「划线互动」页）用的查询：举报 / 待审队列、处理、数据。
 * 内容只给管理员看；手机号打码，统计里不出现任何个人标识。
 */

const num = (v: any) => Number(v) || 0;
const marks = (n: number) => new Array(n).fill('?').join(',');

export function maskPhone(p: string): string {
  const s = String(p || '');
  return /^\d{11}$/.test(s)
    ? `${s.slice(0, 3)}****${s.slice(-4)}`
    : s
    ? '***'
    : '';
}

export interface QueueItem {
  type: 'note' | 'reply';
  id: number;
  /** 想法 id（回复时是它所在的想法） */
  annotationId: number;
  content: string;
  selectedText: string;
  articleKey: string;
  module: string;
  author: string;
  authorPhone: string;
  status: string;
  reports: number;
  reasons: string[];
  /** 为什么进队列：举报 / 命中危机词 */
  why: 'report' | 'crisis';
  time: number;
}

export class AnnotationAdmin {
  constructor(private q: QueryFn) {}

  private async names(ids: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const uniq = Array.from(new Set(ids.filter(Boolean)));
    if (!uniq.length) return out;
    const rows = (await this.q(
      `SELECT id, phoneNumber, nickName FROM \`user\` WHERE phoneNumber IN (${marks(
        uniq.length
      )})`,
      uniq
    )) as any[];
    for (const r of rows)
      out.set(String(r.phoneNumber), publicNickName(r.nickName, r));
    return out;
  }

  /** 待处理：有未处理举报的，加上在审（held）的 */
  async queue(): Promise<{
    items: QueueItem[];
    overview: Record<string, number>;
  }> {
    const reported = (await this.q(
      `SELECT target_type t, target_id id, COUNT(*) n,
              GROUP_CONCAT(NULLIF(reason, '') SEPARATOR '\n') reasons,
              UNIX_TIMESTAMP(MAX(created_at)) ts
       FROM annotation_report WHERE handled = 0
       GROUP BY target_type, target_id ORDER BY n DESC, ts DESC LIMIT 200`
    )) as any[];
    const heldNotes = (await this.q(
      `SELECT annotation_id id, UNIX_TIMESTAMP(updated_at) ts FROM annotation_flag
       WHERE status = 'held' ORDER BY updated_at DESC LIMIT 200`
    )) as any[];
    const heldReplies = (await this.q(
      `SELECT id, UNIX_TIMESTAMP(created_at) ts FROM annotation_reply
       WHERE status = 'held' ORDER BY id DESC LIMIT 200`
    )) as any[];

    const want = new Map<
      string,
      { reports: number; reasons: string[]; ts: number }
    >();
    const k = (t: string, id: number) => `${t}:${id}`;
    for (const r of reported)
      want.set(k(r.t, num(r.id)), {
        reports: num(r.n),
        reasons: String(r.reasons || '')
          .split('\n')
          .filter(Boolean)
          .slice(0, 5),
        ts: num(r.ts),
      });
    for (const r of heldNotes)
      if (!want.has(k('note', num(r.id))))
        want.set(k('note', num(r.id)), {
          reports: 0,
          reasons: [],
          ts: num(r.ts),
        });
    for (const r of heldReplies)
      if (!want.has(k('reply', num(r.id))))
        want.set(k('reply', num(r.id)), {
          reports: 0,
          reasons: [],
          ts: num(r.ts),
        });

    const noteIds = [...want.keys()]
      .filter(x => x.startsWith('note:'))
      .map(x => num(x.slice(5)));
    const replyIds = [...want.keys()]
      .filter(x => x.startsWith('reply:'))
      .map(x => num(x.slice(6)));
    const replies = replyIds.length
      ? ((await this.q(
          `SELECT id, annotation_id, user_id, content, status FROM annotation_reply WHERE id IN (${marks(
            replyIds.length
          )})`,
          replyIds
        )) as any[])
      : [];
    const allNoteIds = Array.from(
      new Set([...noteIds, ...replies.map(r => num(r.annotation_id))])
    );
    const notes = allNoteIds.length
      ? ((await this.q(
          `SELECT a.id, a.userId, a.articleKey, a.module, a.selectedText, a.noteContent,
                  COALESCE(f.status, 'approved') status
           FROM article_annotation a LEFT JOIN annotation_flag f ON f.annotation_id = a.id
           WHERE a.id IN (${marks(allNoteIds.length)})`,
          allNoteIds
        )) as any[])
      : [];
    const noteBy = new Map(notes.map(n => [num(n.id), n]));
    const names = await this.names([
      ...notes.map(n => String(n.userId)),
      ...replies.map(r => String(r.user_id)),
    ]);

    const items: QueueItem[] = [];
    for (const [key, meta] of want) {
      const [t, idStr] = key.split(':');
      const id = num(idStr);
      if (t === 'note') {
        const n = noteBy.get(id);
        if (!n || n.status === 'removed') continue;
        items.push({
          type: 'note',
          id,
          annotationId: id,
          content: String(n.noteContent || ''),
          selectedText: String(n.selectedText || ''),
          articleKey: n.articleKey,
          module: n.module,
          author: names.get(String(n.userId)) || '',
          authorPhone: maskPhone(n.userId),
          status: n.status,
          reports: meta.reports,
          reasons: meta.reasons,
          why: meta.reports ? 'report' : 'crisis',
          time: meta.ts,
        });
      } else {
        const r = replies.find(x => num(x.id) === id);
        if (!r || r.status === 'removed') continue;
        const n = noteBy.get(num(r.annotation_id));
        items.push({
          type: 'reply',
          id,
          annotationId: num(r.annotation_id),
          content: String(r.content || ''),
          selectedText: String(n?.selectedText || ''),
          articleKey: n?.articleKey || '',
          module: n?.module || '',
          author: names.get(String(r.user_id)) || '',
          authorPhone: maskPhone(r.user_id),
          status: r.status,
          reports: meta.reports,
          reasons: meta.reasons,
          why: meta.reports ? 'report' : 'crisis',
          time: meta.ts,
        });
      }
    }
    items.sort((a, b) => b.reports - a.reports || b.time - a.time);
    return {
      items,
      overview: {
        pending: items.length,
        reported: items.filter(i => i.why === 'report').length,
        held: items.filter(i => i.status === 'held').length,
      },
    };
  }

  /** 处理：restore=恢复公开，remove=移除（作者也看不到）；该条的举报都标为已处理 */
  async review(
    type: 'note' | 'reply',
    id: number,
    action: 'restore' | 'remove'
  ) {
    const status = action === 'restore' ? 'approved' : 'removed';
    if (type === 'note') {
      await this.q(
        `INSERT INTO annotation_flag (annotation_id, private, status) VALUES (?, 0, ?)
         ON DUPLICATE KEY UPDATE status = VALUES(status), updated_at = NOW()`,
        [id, status]
      );
    } else {
      await this.q('UPDATE annotation_reply SET status = ? WHERE id = ?', [
        status,
        id,
      ]);
    }
    await this.q(
      'UPDATE annotation_report SET handled = 1 WHERE target_type = ? AND target_id = ?',
      [type, id]
    );
    return { status };
  }

  /** 数据：近 N 天每天的划线 / 想法 / 回复 / 赞 / 举报，参与人数，热门文章，消息已读率 */
  async stats(days: number, internal: string[]) {
    const d = Math.min(90, Math.max(1, Math.floor(days) || 7));
    const ex = internal.filter(Boolean);
    const notIn = (col: string) =>
      ex.length ? ` AND ${col} NOT IN (${marks(ex.length)})` : '';
    const since = `DATE_SUB(CURDATE(), INTERVAL ${d - 1} DAY)`;

    const daily = new Map<string, Record<string, number>>();
    const add = (rows: any[], key: string) => {
      for (const r of rows) {
        const day = String(r.d).slice(0, 10);
        const row = daily.get(day) || {};
        row[key] = num(r.n);
        daily.set(day, row);
      }
    };
    add(
      (await this.q(
        `SELECT DATE_FORMAT(createTime, '%Y-%m-%d') d, COUNT(*) n FROM article_annotation
         WHERE type = 'highlight' AND createTime >= ${since}${notIn(
          'userId'
        )} GROUP BY d`,
        ex
      )) as any[],
      'highlights'
    );
    add(
      (await this.q(
        `SELECT DATE_FORMAT(createTime, '%Y-%m-%d') d, COUNT(*) n FROM article_annotation
         WHERE type = 'note' AND createTime >= ${since}${notIn(
          'userId'
        )} GROUP BY d`,
        ex
      )) as any[],
      'ideas'
    );
    add(
      (await this.q(
        `SELECT DATE_FORMAT(created_at, '%Y-%m-%d') d, COUNT(*) n FROM annotation_reply
         WHERE created_at >= ${since}${notIn('user_id')} GROUP BY d`,
        ex
      )) as any[],
      'replies'
    );
    add(
      (await this.q(
        `SELECT DATE_FORMAT(created_at, '%Y-%m-%d') d, COUNT(*) n FROM annotation_like
         WHERE created_at >= ${since}${notIn('user_id')} GROUP BY d`,
        ex
      )) as any[],
      'likes'
    );
    add(
      (await this.q(
        `SELECT DATE_FORMAT(created_at, '%Y-%m-%d') d, COUNT(*) n FROM annotation_report
         WHERE created_at >= ${since} GROUP BY d`
      )) as any[],
      'reports'
    );
    const series: Record<string, any>[] = [];
    for (let i = d - 1; i >= 0; i--) {
      const t = new Date(Date.now() + 8 * 3600e3 - i * 86400e3)
        .toISOString()
        .slice(0, 10);
      series.push({
        day: t,
        highlights: 0,
        ideas: 0,
        replies: 0,
        likes: 0,
        reports: 0,
        ...(daily.get(t) || {}),
      });
    }
    const totals = series.reduce((acc, r) => {
      for (const k of ['highlights', 'ideas', 'replies', 'likes', 'reports'])
        acc[k] = (acc[k] || 0) + r[k];
      return acc;
    }, {} as Record<string, number>);

    const people = (await this.q(
      `SELECT COUNT(DISTINCT u) n FROM (
         SELECT userId u FROM article_annotation WHERE createTime >= ${since}${notIn(
        'userId'
      )}
         UNION ALL SELECT user_id u FROM annotation_reply WHERE created_at >= ${since}${notIn(
        'user_id'
      )}
         UNION ALL SELECT user_id u FROM annotation_like WHERE created_at >= ${since}${notIn(
        'user_id'
      )}
       ) x`,
      [...ex, ...ex, ...ex]
    )) as any[];
    const ideaWriters = (await this.q(
      `SELECT COUNT(DISTINCT userId) n FROM article_annotation
       WHERE type = 'note' AND createTime >= ${since}${notIn('userId')}`,
      ex
    )) as any[];
    // 有回应的想法占比：社交到底有没有转起来
    const answered = (await this.q(
      `SELECT COUNT(*) n, SUM(EXISTS(SELECT 1 FROM annotation_reply r WHERE r.annotation_id = a.id AND r.status = 'approved')
                          OR EXISTS(SELECT 1 FROM annotation_like l WHERE l.target_type = 'note' AND l.target_id = a.id)) got
       FROM article_annotation a
       WHERE a.type = 'note' AND a.createTime >= ${since}${notIn('a.userId')}`,
      ex
    )) as any[];

    const topArticles = (await this.q(
      `SELECT articleKey, module, SUM(type = 'note') ideas, COUNT(*) marks, COUNT(DISTINCT userId) people
       FROM article_annotation WHERE createTime >= ${since}${notIn('userId')}
       GROUP BY articleKey, module ORDER BY ideas DESC, marks DESC LIMIT 10`,
      ex
    )) as any[];

    let notices: any[] = [];
    try {
      notices = (await this.q(
        `SELECT kind, COUNT(*) n, SUM(read_at IS NOT NULL) readn FROM user_notice
         WHERE created_at >= ${since}${notIn(
          'user_id'
        )} GROUP BY kind ORDER BY n DESC`,
        ex
      )) as any[];
    } catch {
      notices = [];
    }

    return {
      days: d,
      series,
      totals,
      people: num(people[0]?.n),
      ideaWriters: num(ideaWriters[0]?.n),
      ideasAnswered: num(answered[0]?.got),
      ideasTotal: num(answered[0]?.n),
      topArticles: topArticles.map(r => ({
        articleKey: r.articleKey,
        module: r.module,
        ideas: num(r.ideas),
        marks: num(r.marks),
        people: num(r.people),
      })),
      notices: notices.map(r => ({
        kind: r.kind,
        sent: num(r.n),
        read: num(r.readn),
      })),
    };
  }
}
