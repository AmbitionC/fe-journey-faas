import type { QueryFn } from '../../mcp/store';
import { CleanIntent, IntentStatus, OPTIONS, OptionGroup, PlanKey } from './rules';

/**
 * 冲刺营意向登记的存储（主库，表 bootcamp_intent 由本模块唯一拥有，建表幂等）。
 * 一人一期一条：再次提交就是修改；用户自己撤回记 withdrawn，不删行（看板要看流失）。
 */

export interface IntentRow {
  id: number;
  cohort: string;
  user_id: string;
  plan: string;
  school: string | null;
  degree: string | null;
  project_brief: string | null;
  resume_link: string | null;
  wechat: string | null;
  stage: string;
  direction: string;
  level: string;
  needs: string;
  hours: string | null;
  budget: string | null;
  note: string | null;
  source: string | null;
  status: IntentStatus | 'withdrawn';
  admin_note: string | null;
  created_at: string;
  updated_at: string;
}

export interface MyIntent extends CleanIntent {
  status: string;
  createdAt: string;
  updatedAt: string;
}

const parseNeeds = (s: string | null): string[] => {
  try {
    const v = JSON.parse(s || '[]');
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
};

export class BootcampStore {
  private schemaReady: Promise<void> | null = null;

  constructor(private q: QueryFn) {}

  ensureSchema(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = this.q(`CREATE TABLE IF NOT EXISTS bootcamp_intent (
          id BIGINT AUTO_INCREMENT PRIMARY KEY,
          cohort VARCHAR(32) NOT NULL,
          user_id VARCHAR(64) NOT NULL,
          plan VARCHAR(16) NOT NULL DEFAULT 'standard',
          school VARCHAR(80) NULL,
          degree VARCHAR(16) NULL,
          project_brief VARCHAR(1000) NULL,
          resume_link VARCHAR(400) NULL,
          wechat VARCHAR(32) NULL,
          stage VARCHAR(16) NOT NULL,
          direction VARCHAR(16) NOT NULL,
          level VARCHAR(16) NOT NULL,
          needs VARCHAR(255) NOT NULL,
          hours VARCHAR(16) NULL,
          budget VARCHAR(16) NULL,
          note VARCHAR(600) NULL,
          source VARCHAR(64) NULL,
          status VARCHAR(16) NOT NULL DEFAULT 'new',
          admin_note VARCHAR(600) NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE KEY uk_cohort_user (cohort, user_id),
          KEY idx_cohort_status (cohort, status)
        ) DEFAULT CHARSET=utf8mb4`).then(
        () => undefined,
        e => {
          this.schemaReady = null;
          throw e;
        }
      );
    }
    return this.schemaReady;
  }

  private notIn(exclude: string[], params: any[]): string {
    if (!exclude.length) return '';
    params.push(...exclude);
    return ` AND user_id NOT IN (${exclude.map(() => '?').join(',')})`;
  }

  /** 提交或修改；撤回过的再提交回到「新登记」。返回是否首次登记 */
  async upsert(
    cohort: string,
    userId: string,
    v: CleanIntent,
    source: string | null
  ): Promise<{ created: boolean }> {
    await this.ensureSchema();
    const existed = await this.q(
      'SELECT id FROM bootcamp_intent WHERE cohort = ? AND user_id = ?',
      [cohort, userId]
    );
    await this.q(
      `INSERT INTO bootcamp_intent
        (cohort, user_id, plan, school, degree, project_brief, resume_link,
         wechat, stage, direction, level, needs, hours, budget, note, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
        plan = VALUES(plan), school = VALUES(school), degree = VALUES(degree),
        project_brief = VALUES(project_brief), resume_link = VALUES(resume_link),
        wechat = VALUES(wechat), stage = VALUES(stage), direction = VALUES(direction),
        level = VALUES(level), needs = VALUES(needs), hours = VALUES(hours),
        budget = VALUES(budget), note = VALUES(note),
        status = IF(status = 'withdrawn', 'new', status),
        updated_at = CURRENT_TIMESTAMP`,
      [
        cohort,
        userId,
        v.plan,
        v.school,
        v.degree,
        v.projectBrief,
        v.resumeLink,
        v.wechat,
        v.stage,
        v.direction,
        v.level,
        JSON.stringify(v.needs),
        v.hours,
        v.budget,
        v.note,
        source,
      ]
    );
    return { created: !existed?.length };
  }

  async withdraw(cohort: string, userId: string): Promise<boolean> {
    await this.ensureSchema();
    const r = await this.q(
      `UPDATE bootcamp_intent SET status = 'withdrawn', updated_at = CURRENT_TIMESTAMP
        WHERE cohort = ? AND user_id = ? AND status <> 'withdrawn'`,
      [cohort, userId]
    );
    return Number(r?.affectedRows || 0) > 0;
  }

  async mine(cohort: string, userId: string): Promise<MyIntent | null> {
    await this.ensureSchema();
    const rows: IntentRow[] = await this.q(
      'SELECT * FROM bootcamp_intent WHERE cohort = ? AND user_id = ?',
      [cohort, userId]
    );
    const r = rows?.[0];
    if (!r || r.status === 'withdrawn') return null;
    return {
      plan: (r.plan === 'guarantee' ? 'guarantee' : 'standard') as PlanKey,
      school: r.school,
      degree: r.degree,
      projectBrief: r.project_brief,
      resumeLink: r.resume_link,
      wechat: r.wechat,
      stage: r.stage,
      direction: r.direction,
      level: r.level,
      needs: parseNeeds(r.needs),
      hours: r.hours,
      budget: r.budget,
      note: r.note,
      status: r.status,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  /** 各版本有效登记人数（不含撤回、不含内部账号） */
  async countsByPlan(
    cohort: string,
    exclude: string[] = []
  ): Promise<Record<PlanKey, number>> {
    await this.ensureSchema();
    const params: any[] = [cohort];
    const ni = this.notIn(exclude, params);
    const rows = await this.q(
      `SELECT plan, COUNT(*) n FROM bootcamp_intent
        WHERE cohort = ? AND status <> 'withdrawn'${ni} GROUP BY plan`,
      params
    );
    const out: Record<PlanKey, number> = { standard: 0, guarantee: 0 };
    for (const r of rows || [])
      if (r.plan === 'guarantee' || r.plan === 'standard')
        out[r.plan as PlanKey] = Number(r.n || 0);
    return out;
  }

  /** 有效登记人数（不含撤回、不含内部账号） */
  async activeCount(cohort: string, exclude: string[] = []): Promise<number> {
    await this.ensureSchema();
    const params: any[] = [cohort];
    const ni = this.notIn(exclude, params);
    const rows = await this.q(
      `SELECT COUNT(*) n FROM bootcamp_intent WHERE cohort = ? AND status <> 'withdrawn'${ni}`,
      params
    );
    return Number(rows?.[0]?.n || 0);
  }

  /** 管理后台列表：含撤回的，内部账号也列出但打标 */
  async list(cohort: string, exclude: string[] = []) {
    await this.ensureSchema();
    const rows: IntentRow[] = await this.q(
      'SELECT * FROM bootcamp_intent WHERE cohort = ? ORDER BY created_at DESC, id DESC',
      [cohort]
    );
    const ex = new Set(exclude);
    return (rows || []).map(r => ({
      id: Number(r.id),
      userId: r.user_id,
      plan: r.plan,
      school: r.school,
      degree: r.degree,
      projectBrief: r.project_brief,
      resumeLink: r.resume_link,
      wechat: r.wechat,
      stage: r.stage,
      direction: r.direction,
      level: r.level,
      needs: parseNeeds(r.needs),
      hours: r.hours,
      budget: r.budget,
      note: r.note,
      source: r.source,
      status: r.status,
      adminNote: r.admin_note,
      internal: ex.has(r.user_id),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  async setStatus(
    id: number,
    status: IntentStatus,
    adminNote?: string | null
  ): Promise<boolean> {
    await this.ensureSchema();
    const r = await this.q(
      `UPDATE bootcamp_intent SET status = ?, admin_note = COALESCE(?, admin_note),
        updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [status, adminNote ?? null, id]
    );
    return Number(r?.affectedRows || 0) > 0;
  }

  /** 看板：分布、每日新增、状态，外加 event_log 里的页面漏斗（表不存在时留空） */
  async stats(
    cohort: string,
    exclude: string[] = [],
    opts: Partial<Record<OptionGroup, Record<string, string>>> = OPTIONS,
    /** 页面漏斗取哪一组埋点：冲刺营 bootcamp_*，一对一咨询 consult_* */
    eventPrefix: 'bootcamp' | 'consult' = 'bootcamp'
  ) {
    const rows = (await this.list(cohort, exclude)).filter(r => !r.internal);
    const active = rows.filter(r => r.status !== 'withdrawn');
    const dist = (g: OptionGroup, pick: (r: (typeof rows)[0]) => string[]) => {
      const out: Record<string, number> = {};
      for (const k of Object.keys(opts[g] || {})) out[k] = 0;
      for (const r of active) for (const v of pick(r)) if (v in out) out[v] += 1;
      return out;
    };
    const byStatus: Record<string, number> = {};
    for (const r of rows) byStatus[r.status] = (byStatus[r.status] || 0) + 1;
    const byDay: Record<string, number> = {};
    for (const r of rows) {
      const d = r.createdAt.slice(0, 10);
      byDay[d] = (byDay[d] || 0) + 1;
    }
    let funnel: { event: string; pv: number; uv: number }[] = [];
    try {
      const params: any[] = [];
      let ni = '';
      if (exclude.length) {
        params.push(...exclude);
        ni = ` AND (userId IS NULL OR userId NOT IN (${exclude
          .map(() => '?')
          .join(',')}))`;
      }
      const ev = await this.q(
        `SELECT event, COUNT(*) pv, COUNT(DISTINCT userId) uv FROM event_log
          WHERE event LIKE ?${ni} GROUP BY event`,
        [`${eventPrefix}\\_%`, ...params]
      );
      funnel = (ev || []).map((e: any) => ({
        event: String(e.event),
        pv: Number(e.pv),
        uv: Number(e.uv),
      }));
    } catch {
      funnel = [];
    }
    return {
      total: rows.length,
      active: active.length,
      withdrawn: rows.length - active.length,
      byStatus,
      byDay,
      stage: dist('stage', r => [r.stage]),
      direction: dist('direction', r => [r.direction]),
      level: dist('level', r => [r.level]),
      needs: dist('needs', r => r.needs),
      hours: dist('hours', r => (r.hours ? [r.hours] : [])),
      budget: dist('budget', r => (r.budget ? [r.budget] : [])),
      plan: dist('plan', r => [r.plan]),
      degree: dist('degree', r => (r.degree ? [r.degree] : [])),
      funnel,
    };
  }
}
