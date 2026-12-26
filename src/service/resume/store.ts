import { DataSource, EntityManager } from 'typeorm';
import { ModelResult, MODEL, TIMEOUT_MS } from './client';
import { check, CONSENT, ErrorCode, ResumeDocument } from './input';
import { PROMPT_VERSION, RUBRIC_VERSION, SCHEMA_VERSION } from './prompt';
import { Reports } from './report';
import { KEY_VERSION, ReportVault } from './vault';

const DAY = 86400000;
export const RETENTION = 30 * DAY;
export const LEASE = TIMEOUT_MS + 12000;
const dayAt = (ms: number) => Math.floor((ms + 8 * 3600000) / DAY);
const SUMMARY =
  'report_id, state, created_ms, expires_ms, lease_ms, error_code';
function summary(row: any, now: number) {
  const stale = row.state === 'running' && Number(row.lease_ms) <= now;
  return {
    id: row.report_id as string,
    status: stale
      ? 'uncertain'
      : (row.state as 'ready' | 'failed' | 'running' | 'uncertain'),
    createdAt: Number(row.created_ms),
    expiresAt: Number(row.expires_ms),
    error: stale ? 'UNCERTAIN' : (row.error_code as ErrorCode | null),
  };
}
type Outcome =
  | { reports: Reports; meta: ModelResult['meta'] }
  | { error: ErrorCode };

export interface Limits {
  free: number;
  member: number;
  dailyAttempts: number;
}
export const DEFAULT_LIMITS: Limits = {
  free: 2,
  member: 10,
  dailyAttempts: 500,
};
/**
 * One row per pseudonymous owner serializes reservation and finalization. No open
 * transaction or DB connection while the provider is running. Clock values are UTC ms.
 */
export class ReportStore {
  constructor(
    private db: DataSource,
    private vault: ReportVault,
    private limits = DEFAULT_LIMITS,
    private now: () => number = Date.now
  ) {}

  private async lock(tx: EntityManager, owner: string, now: number) {
    await tx.query(
      'INSERT INTO resume_analysis_budget(owner_hash,day_no,updated_ms) VALUES (?,?,?) ' +
        'ON DUPLICATE KEY UPDATE updated_ms=VALUES(updated_ms)',
      [owner, dayAt(now), now]
    );
    const [row] = await tx.query(
      'SELECT * FROM resume_analysis_budget WHERE owner_hash=? FOR UPDATE',
      [owner]
    );
    if (row.day_no !== dayAt(now)) {
      await tx.query(
        'UPDATE resume_analysis_budget SET day_no=?,attempts=0,successes=0 WHERE owner_hash=?',
        [dayAt(now), owner]
      );
      return { attempts: 0, successes: 0 };
    }
    return row;
  }

  private expire(tx: EntityManager, owner: string, now: number) {
    return tx.query(
      "UPDATE resume_analysis_report SET state='uncertain',error_code='UNCERTAIN',document_mac=NULL,lease_ms=NULL,finished_ms=? " +
        "WHERE owner_hash=? AND state='running' AND lease_ms<=?",
      [now, owner, now]
    );
  }

  async reserve(
    owner: string,
    id: string,
    doc: ResumeDocument,
    member: boolean,
    admit: () => boolean = () => true
  ) {
    const digest = this.vault.digest(owner, doc);
    return this.db.transaction('READ COMMITTED', async tx => {
      const now = this.now();
      const quota = await this.lock(tx, owner, now);
      await this.expire(tx, owner, now);
      // The unique key stays reserved for a tombstone. Expired rows must not block a new draft.
      await tx.query(
        'DELETE FROM resume_analysis_report WHERE owner_hash=? AND expires_ms<=?',
        [owner, now]
      );
      const [existing] = await tx.query(
        'SELECT report_id,document_mac,state FROM resume_analysis_report WHERE owner_hash=? AND report_id=?',
        [owner, id]
      );
      if (existing) {
        check(existing.state !== 'deleted', 'MISSING');
        check(
          !existing.document_mac || existing.document_mac === digest,
          'CONFLICT'
        );
        return { id, claimed: false };
      }
      const [same] = await tx.query(
        'SELECT report_id FROM resume_analysis_report WHERE owner_hash=? AND document_mac=?',
        [owner, digest]
      );
      if (same) return { id: String(same.report_id), claimed: false };
      const [busy] = await tx.query(
        "SELECT 1 FROM resume_analysis_report WHERE owner_hash=? AND state='running' LIMIT 1",
        [owner]
      );
      check(!busy, 'BUSY');
      const cap = member ? this.limits.member : this.limits.free;
      check(quota.successes < cap && quota.attempts < cap + 3, 'LIMIT');
      // Cost fuse counts every outbound attempt (also errors), across instances.
      const fleet = await this.lock(tx, 'global', now);
      // Obtain the in-process slot before charging attempts. The callback is
      // synchronous and must never block, query or call the model.
      check(fleet.attempts < this.limits.dailyAttempts && admit(), 'BUSY');
      await tx.query(
        'UPDATE resume_analysis_budget SET attempts=attempts+1 WHERE owner_hash IN (?,?)',
        [owner, 'global']
      );
      await tx.query(
        'INSERT INTO resume_analysis_report(owner_hash,report_id,document_mac,state,created_ms,expires_ms,lease_ms,' +
          'model_alias,prompt_version,rubric_version,schema_version,consent_version,key_version) ' +
          "VALUES(?,?,?,'running',?,?,?,?,?,?,?,?,?)",
        [
          owner,
          id,
          digest,
          now,
          now + RETENTION,
          now + LEASE,
          MODEL,
          PROMPT_VERSION,
          RUBRIC_VERSION,
          SCHEMA_VERSION,
          CONSENT,
          KEY_VERSION,
        ]
      );
      return { id, claimed: true };
    });
  }

  async finish(owner: string, id: string, outcome: Outcome) {
    const sealed =
      'reports' in outcome
        ? {
            full: this.vault.seal(owner, id, 'full', outcome.reports.full),
            preview: this.vault.seal(
              owner,
              id,
              'preview',
              outcome.reports.preview
            ),
          }
        : null;
    return this.db.transaction('READ COMMITTED', async tx => {
      await this.lock(tx, owner, this.now());
      const now = this.now();
      const [current] = await tx.query(
        "SELECT created_ms,lease_ms FROM resume_analysis_report WHERE owner_hash=? AND report_id=? AND state='running' FOR UPDATE",
        [owner, id]
      );
      if (!current) return false;
      if (Number(current.lease_ms) <= now) {
        await this.expire(tx, owner, now);
        return false;
      }
      const where =
        " WHERE owner_hash=? AND report_id=? AND state='running' AND lease_ms>?";
      if ('error' in outcome) {
        const state = outcome.error === 'UNCERTAIN' ? 'uncertain' : 'failed';
        const res = await tx.query(
          'UPDATE resume_analysis_report SET state=?,error_code=?,finished_ms=?,lease_ms=NULL,document_mac=NULL' +
            where,
          [state, outcome.error, now, owner, id, now]
        );
        return res.affectedRows === 1;
      }
      const m = outcome.meta;
      const res = await tx.query(
        "UPDATE resume_analysis_report SET state='ready',finished_ms=?,lease_ms=NULL,preview_cipher=?,full_cipher=?," +
          'model_returned=?,fingerprint=?,input_tokens=?,output_tokens=?,duration_ms=?' +
          where,
        [
          now,
          sealed.preview,
          sealed.full,
          m.model,
          m.fingerprint,
          m.inputTokens,
          m.outputTokens,
          m.durationMs,
          owner,
          id,
          now,
        ]
      );
      if (res.affectedRows !== 1) return false;
      await tx.query(
        'UPDATE resume_analysis_budget SET successes=successes+1 WHERE owner_hash=? AND day_no=?',
        [owner, dayAt(Number(current.created_ms))]
      );
      return true;
    });
  }

  async get(owner: string, id: string, member: boolean) {
    const scope = member ? 'full' : 'preview';
    const now = this.now();
    const [row] = await this.db.query(
      'SELECT ' +
        SUMMARY +
        ',key_version,' +
        scope +
        '_cipher AS payload FROM resume_analysis_report ' +
        "WHERE owner_hash=? AND report_id=? AND state<>'deleted' AND expires_ms>?",
      [owner, id, now]
    );
    check(row, 'MISSING');
    const info = summary(row, now);
    if (info.status !== 'ready') return info;
    const report = this.vault.open(
      owner,
      id,
      scope,
      row.payload,
      Number(row.key_version)
    );
    return { ...info, report };
  }

  async list(owner: string) {
    const now = this.now();
    const rows = await this.db.query(
      'SELECT ' +
        SUMMARY +
        ' FROM resume_analysis_report ' +
        "WHERE owner_hash=? AND state<>'deleted' AND expires_ms>? ORDER BY created_ms DESC,report_id DESC LIMIT 720",
      [owner, now]
    );
    return rows.map(row => summary(row, now));
  }

  async remove(owner: string, id: string) {
    const now = this.now();
    // No original file, input text, digest or encrypted report remains after this update.
    const result = await this.db.query(
      "UPDATE resume_analysis_report SET state='deleted',lease_ms=NULL,error_code=NULL,document_mac=NULL," +
        'preview_cipher=NULL,full_cipher=NULL,model_returned=NULL,fingerprint=NULL,input_tokens=NULL,output_tokens=NULL,' +
        'duration_ms=NULL,expires_ms=?,finished_ms=? ' +
        "WHERE owner_hash=? AND report_id=? AND state<>'deleted' AND expires_ms>?",
      [now + DAY, now, owner, id, now]
    );
    check(result.affectedRows === 1, 'MISSING');
  }

  async purge() {
    const now = this.now();
    await this.db.query(
      'DELETE FROM resume_analysis_report WHERE expires_ms<=? ORDER BY expires_ms LIMIT 50',
      [now]
    );
    await this.db.query(
      'DELETE FROM resume_analysis_budget WHERE updated_ms<? ORDER BY updated_ms LIMIT 25',
      [now - 2 * DAY]
    );
  }
}
