import { Provide } from '@midwayjs/core';
import { InjectDataSource } from '@midwayjs/typeorm';
import { DataSource } from 'typeorm';
import {
  channelKey,
  dayKey,
  DraftError,
  RecordRow,
  Scope,
  stale,
} from './model';

const fields =
  'day_key AS day, channel, slot, revision, actor, recorded_at AS at, action_name AS action, snapshot';
const whereSlot = 'day_key=? AND channel=? AND slot=?';
const args = (scope: Scope) => [scope.day, scope.channel, scope.slot];

@Provide()
export class XhsDraftStore {
  @InjectDataSource() db: DataSource;

  // Reuse the existing MySQL pool. Use prepared statements on its connection:
  // the default ORM query logger includes parameters (private copy and object references).
  private async execute(sql: string, params: unknown[]) {
    const runner = this.db.createQueryRunner();
    try {
      const conn = await runner.connect();
      const [rows] = await conn.promise().execute(sql, params);
      return rows;
    } finally {
      await runner.release();
    }
  }

  async current(scope: Scope): Promise<RecordRow | undefined> {
    const rows = await this.execute(
      `SELECT ${fields} FROM xhs_draft_revision WHERE ${whereSlot} ORDER BY revision DESC LIMIT 1`,
      args(scope)
    );
    return rows[0];
  }

  async append(row: RecordRow) {
    try {
      await this.execute(
        'INSERT INTO xhs_draft_revision (day_key,channel,slot,revision,actor,recorded_at,action_name,snapshot) VALUES (?,?,?,?,?,?,?,?)',
        [
          ...args(row),
          row.revision,
          row.actor,
          row.at,
          row.action,
          JSON.stringify(row.snapshot),
        ]
      );
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') throw stale();
      throw err;
    }
  }

  async history(scope: Scope, revision: number) {
    return this.execute(
      `SELECT revision, actor, recorded_at AS at, action_name AS action,
              CASE WHEN action_name='review' THEN snapshot->>'$.reviewed.note' END AS note,
              CASE WHEN action_name='failed' THEN snapshot->>'$.failure' END AS failure,
              CASE WHEN action_name IN ('feedback','topicFeedback') THEN snapshot->>'$.tasteEvent.target' END AS tasteTarget,
              CASE WHEN action_name IN ('feedback','topicFeedback') THEN NULLIF(snapshot->>'$.tasteEvent.taste','null') END AS taste,
              CASE WHEN action_name IN ('feedback','topicFeedback') THEN snapshot->>'$.tasteEvent.fingerprint' END AS tasteFingerprint,
              CASE WHEN action_name='topicFeedback' THEN snapshot->>'$.tasteEvent.topicId' END AS topicId,
              CASE WHEN action_name IN ('feedback','topicFeedback') THEN snapshot->>'$.tasteEvent.reason' END AS tasteReason
       FROM xhs_draft_revision WHERE ${whereSlot} AND revision<=? ORDER BY revision DESC LIMIT 50`,
      [...args(scope), revision]
    );
  }

  async list(query: any) {
    const filters: string[] = [];
    const params: unknown[] = [];
    if (query.day) {
      filters.push('day_key=?');
      params.push(dayKey(query.day));
    }
    if (query.channel) {
      filters.push('channel=?');
      params.push(channelKey(query.channel));
    }
    const page = Number(query.page || 1);
    if (!Number.isInteger(page) || page < 1 || page > 10000)
      throw new DraftError('页码有误');
    if (query.status && !['draft', 'published'].includes(query.status))
      throw new DraftError('状态有误');
    const published = query.status === 'published' ? 'IS NOT NULL' : 'IS NULL';
    // Check status after selecting the latest revision; edits and reopens hide obsolete states.
    const rows: RecordRow[] = await this.execute(
      `SELECT ${fields} FROM xhs_draft_revision AS d
       JOIN (SELECT day_key, channel, slot, MAX(revision) AS revision FROM xhs_draft_revision
         ${
           filters.length ? 'WHERE ' + filters.join(' AND ') : ''
         } GROUP BY day_key, channel, slot) AS latest
       USING (day_key, channel, slot, revision)
       ${query.status ? "WHERE snapshot->>'$.publishedAt' " + published : ''}
       ORDER BY day_key DESC, channel, slot LIMIT 21 OFFSET ${(page - 1) * 20}`,
      params
    );
    return { items: rows.slice(0, 20), hasMore: rows.length > 20 };
  }
}
