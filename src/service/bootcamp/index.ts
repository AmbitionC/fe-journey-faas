import { Provide, Inject, Config } from '@midwayjs/core';
import { TypeORMDataSourceManager } from '@midwayjs/typeorm';
import { R } from '../../common/base.error.utils';
import { sendAlertMail } from '../../mcp/payNotify';
import { BootcampStore } from './store';
import {
  COHORT,
  CONSULT,
  CONSULT_OPTIONS,
  cleanConsult,
  OPTIONS,
  STATUSES,
  IntentInput,
  IntentStatus,
  SHOW_COUNT_MIN,
  cleanIntent,
  daysLeft,
  intentClosed,
  publicCount,
} from './rules';

let sharedStore: BootcampStore | null = null;
let sharedQuery: unknown = null;

const ADMIN_URL = 'https://front-end-journey-manager.vercel.app/bootcamp';

@Provide()
export class BootcampService {
  @Inject()
  dataSourceManager: TypeORMDataSourceManager;

  /** 内部 / 自测账号（和增长看板同一份名单）：不计入人数、看板里打标 */
  @Config('growthInternalUserIds')
  internalUserIds: string[];

  /** 测试替身：告警邮件 */
  alert: (subject: string, text: string) => Promise<unknown> = (s, t) =>
    sendAlertMail(process.env, s, t);

  /** 测试替身：当前时间 */
  now: () => Date = () => new Date();

  get store(): BootcampStore {
    const ds = this.dataSourceManager.getDataSource('default');
    if (!sharedStore || sharedQuery !== ds.query) {
      sharedQuery = ds.query;
      sharedStore = new BootcampStore((sql, params) => ds.query(sql, params));
    }
    return sharedStore;
  }

  private get exclude(): string[] {
    return this.internalUserIds || [];
  }

  /** 页面信息：本期配置 + 真实数字 + 我的登记（登录时） */
  async info(userId?: string) {
    const now = this.now();
    const byPlan = await this.store.countsByPlan(COHORT.slug, this.exclude);
    const count = byPlan.standard + byPlan.guarantee;
    const mine = userId ? await this.store.mine(COHORT.slug, userId) : null;
    return {
      cohort: COHORT,
      options: OPTIONS,
      closed: intentClosed(COHORT, now),
      daysLeft: daysLeft(COHORT, now),
      /** 不到门槛为 null：页面不展示人数 */
      intentCount: publicCount(count),
      showCountMin: SHOW_COUNT_MIN,
      mine,
    };
  }

  async submit(userId: string, body: IntentInput & { source?: string }) {
    if (intentClosed(COHORT, this.now()))
      throw R.validateError('本期意向登记已截止，开营后会公布下一期安排');
    const r = cleanIntent(body);
    if (r.ok === false) throw R.validateError(r.error);
    const source = body?.source ? String(body.source).slice(0, 64) : null;
    const { created } = await this.store.upsert(
      COHORT.slug,
      userId,
      r.value,
      source
    );
    if (created && !this.exclude.includes(userId)) {
      const n = await this.store.activeCount(COHORT.slug, this.exclude);
      const v = r.value;
      this.alert(
        `冲刺营新意向（第 ${n} 位）`,
        [
          `【${OPTIONS.plan[v.plan]}】${OPTIONS.stage[v.stage as keyof typeof OPTIONS.stage]} · ${
            OPTIONS.direction[v.direction as keyof typeof OPTIONS.direction]
          } · ${OPTIONS.level[v.level as keyof typeof OPTIONS.level]}`,
          `想要：${v.needs
            .map(k => OPTIONS.needs[k as keyof typeof OPTIONS.needs])
            .join('、')}`,
          v.budget
            ? `价位：${OPTIONS.budget[v.budget as keyof typeof OPTIONS.budget]}`
            : '',
          v.school ? `学校：${v.school}` : '',
          v.projectBrief ? `项目：${v.projectBrief}` : '',
          v.note ? `留言：${v.note}` : '',
          `联系方式在管理后台：${ADMIN_URL}`,
        ]
          .filter(Boolean)
          .join('\n')
      ).catch(() => undefined);
    }
    return {
      created,
      mine: await this.store.mine(COHORT.slug, userId),
    };
  }

  async withdraw(userId: string) {
    const ok = await this.store.withdraw(COHORT.slug, userId);
    return { withdrawn: ok };
  }

  /** 一对一咨询报名：页面信息（只有我的报名，不出人数） */
  async consultInfo(userId?: string) {
    return {
      name: CONSULT.name,
      options: CONSULT_OPTIONS,
      mine: userId ? await this.store.mine(CONSULT.slug, userId) : null,
    };
  }

  async consultSubmit(userId: string, body: IntentInput & { source?: string }) {
    const r = cleanConsult(body);
    if (r.ok === false) throw R.validateError(r.error);
    const source = body?.source ? String(body.source).slice(0, 64) : null;
    const { created } = await this.store.upsert(
      CONSULT.slug,
      userId,
      r.value,
      source
    );
    if (created && !this.exclude.includes(userId)) {
      const n = await this.store.activeCount(CONSULT.slug, this.exclude);
      const v = r.value;
      this.alert(
        `一对一咨询新报名（第 ${n} 位）`,
        [
          OPTIONS.stage[v.stage as keyof typeof OPTIONS.stage],
          `想要：${v.needs
            .map(k => CONSULT_OPTIONS.needs[k as keyof typeof CONSULT_OPTIONS.needs])
            .join('、')}`,
          v.budget
            ? `价位：${CONSULT_OPTIONS.budget[v.budget as keyof typeof CONSULT_OPTIONS.budget]}`
            : '',
          v.note ? `留言：${v.note}` : '',
          `联系方式在管理后台：${ADMIN_URL}?kind=consult`,
        ]
          .filter(Boolean)
          .join('\n')
      ).catch(() => undefined);
    }
    return { created, mine: await this.store.mine(CONSULT.slug, userId) };
  }

  async consultWithdraw(userId: string) {
    return { withdrawn: await this.store.withdraw(CONSULT.slug, userId) };
  }

  /** 管理后台列表：kind = consult 看一对一咨询报名，其余看冲刺营 */
  async adminList(kind?: string) {
    if (kind === 'consult')
      return {
        kind: 'consult',
        cohort: { slug: CONSULT.slug, name: CONSULT.name },
        options: CONSULT_OPTIONS,
        statuses: STATUSES,
        rows: await this.store.list(CONSULT.slug, this.exclude),
      };
    return {
      cohort: COHORT,
      options: OPTIONS,
      statuses: STATUSES,
      rows: await this.store.list(COHORT.slug, this.exclude),
    };
  }

  async adminStats(kind?: string) {
    if (kind === 'consult')
      return {
        kind: 'consult',
        cohort: { slug: CONSULT.slug, name: CONSULT.name },
        options: CONSULT_OPTIONS,
        statuses: STATUSES,
        ...(await this.store.stats(
          CONSULT.slug,
          this.exclude,
          CONSULT_OPTIONS,
          'consult'
        )),
      };
    return {
      cohort: COHORT,
      options: OPTIONS,
      statuses: STATUSES,
      ...(await this.store.stats(COHORT.slug, this.exclude)),
    };
  }

  async adminSetStatus(id: number, status: string, adminNote?: string) {
    if (!Object.prototype.hasOwnProperty.call(STATUSES, status))
      throw R.validateError('状态不对');
    const note =
      adminNote === undefined || adminNote === null
        ? null
        : String(adminNote).trim().slice(0, 300);
    const ok = await this.store.setStatus(
      Number(id),
      status as IntentStatus,
      note
    );
    if (!ok) throw R.validateError('没有这条登记');
    return { ok };
  }
}
