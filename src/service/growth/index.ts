import { Provide, Config, Inject, httpError } from '@midwayjs/core';
import { InjectEntityModel } from '@midwayjs/typeorm';
import { Repository } from 'typeorm';
import { UserEntity } from '../../entity/user';
import { OrderEntity } from '../../entity/order';
import { BookOrderEntity } from '../../entity/bookOrder';
import { EventLogEntity } from '../../entity/eventLog';
import { AiUsageLogEntity } from '../../entity/aiUsageLog';
import { GrowthStatEntity } from '../../entity/growthStat';
import { GrowthReviewEntity } from '../../entity/growthReview';
import { buildPdfSalesReport, pdfSalesWindow } from './pdfSales';
import { InvestDbService } from '../invest/db';
import { skillSummary } from './skillSummary';
import { referralSummary } from './referralSummary';
import { findSku } from '../../mcp/billing';
import { ArticleViewLogEntity } from '../../entity/articleViewLog';
import { EntitlementService } from '../entitlement';
import { BOT_UA, ReadingRow, readerKind, summarizeReading } from './readingQuota';
import { isSystemNickName } from '../../common/nickname';

/** 高价 SKU 的订单类型（order.type）；破冰 SKU = pdf + 书籍订单 */
const HIGH_VALUE_ORDER_TYPES = ['member', 'consult'];

/** 主统计按有效资料自报及历史 paid；人工核实是子集，不增减主统计。 */
const ORDER_REVENUE_CONDITION = "(o.status = 'paid' OR (o.type = 'pdf' AND o.status = 'self_reported'))";

/**
 * 项目实战在线试用的用量汇总。**同样是脱敏边界**：导出免登录，所以按人只出
 * 名次和占比，不出任何用户标识；输入行里的 userId 只用来分组。
 */
export function summarizeTrialUsage(
  rows: { userId?: string | null; event?: string; props?: any; day?: string }[]
) {
  const num = (v: any) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const projects: Record<string, { project: string; runs: number; tokens: number; seconds: number; users: Set<string>; stopped: Record<string, number> }> = {};
  const scenarios: Record<string, { scenario: string; runs: number; tokens: number }> = {};
  const denied: Record<string, number> = {};
  const perUser: Record<string, { runs: number; tokens: number; denied: number }> = {};
  const perDay: Record<string, number> = {};
  let runs = 0;
  let tokens = 0;
  for (const r of rows || []) {
    const props = typeof r?.props === 'string' ? safeJson(r.props) : r?.props || {};
    const uid = String(r?.userId ?? '');
    const u = (perUser[uid] = perUser[uid] || { runs: 0, tokens: 0, denied: 0 });
    const project = String(props.project || '(未知)').slice(0, 32);
    if (r?.event === 'project_trial_denied') {
      const key = `${project}:${String(props.reason || 'unknown').slice(0, 24)}`;
      denied[key] = (denied[key] || 0) + 1;
      u.denied += 1;
      continue;
    }
    if (r?.event !== 'project_trial_run') continue;
    const t = num(props.inputTokens) + num(props.outputTokens);
    const p = (projects[project] = projects[project] || { project, runs: 0, tokens: 0, seconds: 0, users: new Set(), stopped: {} });
    p.runs += 1;
    p.tokens += t;
    p.seconds += num(props.seconds);
    p.users.add(uid);
    const stopped = String(props.stopped || 'unknown').slice(0, 32);
    p.stopped[stopped] = (p.stopped[stopped] || 0) + 1;
    const sk = `${project}:${String(props.scenario || '(未知)').slice(0, 32)}`;
    const sc = (scenarios[sk] = scenarios[sk] || { scenario: sk, runs: 0, tokens: 0 });
    sc.runs += 1;
    sc.tokens += t;
    u.runs += 1;
    u.tokens += t;
    runs += 1;
    tokens += t;
    if (r.day) perDay[r.day] = (perDay[r.day] || 0) + t;
  }
  const users = Object.values(perUser);
  const topUsers = users
    .filter((u) => u.runs > 0 || u.denied > 0)
    .sort((a, b) => b.tokens - a.tokens || b.denied - a.denied)
    .slice(0, 5)
    .map((u, i) => ({
      rank: i + 1,
      runs: u.runs,
      tokens: u.tokens,
      share: tokens ? Math.round((u.tokens / tokens) * 1000) / 10 : 0,
      denied: u.denied,
    }));
  return {
    runs,
    tokens,
    users: users.filter((u) => u.runs > 0).length,
    byProject: Object.values(projects)
      .sort((a, b) => b.tokens - a.tokens)
      .map((p) => ({
        project: p.project, runs: p.runs, tokens: p.tokens, users: p.users.size,
        avgTokens: p.runs ? Math.round(p.tokens / p.runs) : 0,
        avgSeconds: p.runs ? Math.round(p.seconds / p.runs) : 0,
        stopped: p.stopped,
      })),
    byScenario: Object.values(scenarios).sort((a, b) => b.tokens - a.tokens),
    denied,
    topUsers,
    peakDayTokens: Math.max(0, ...Object.values(perDay)),
    byDay: perDay,
  };
}

function safeJson(s: string): any {
  try {
    return JSON.parse(s) || {};
  } catch {
    return {};
  }
}

/**
 * AI 用量按「谁在花」归类。**这是一道脱敏边界，不是格式化**：
 * ai_usage_log.userId 对真人就是手机号，而复盘导出是免登录（x-sync-secret）的，
 * 所以真人一侧只能出计数，**只有非手机号形态的系统标识可以原样列出**
 * （eval-bot / review / plan-ai / coach-plan 这类调用方自己传的假 userId）。
 * 抽成纯函数是为了让这条边界可被测试直接钉住（见 test/aiUsageSubjects.test.ts）。
 */
export function classifyAiSubjects(
  rows: { id?: string | null; calls?: number | string; tokens?: number | string }[]
): {
  bySubject: { subject: string; calls: number; tokens: number; distinct: number }[];
  systemIds: { id: string; calls: number; tokens: number }[];
} {
  const isHuman = (id: string) => /^\d{11}$/.test(id);
  // 能否原样打印，是一条**白名单**规则，与归桶分开判。
  // 先前写成「不是 11 位手机号就打印」，被用例逮到：`+8617394940726`、
  // `173-9494-0726` 都不满足 11 位纯数字，于是会被当系统标识原样输出——
  // 免登录接口上就是泄号码。改为只放行「系统标识长相」：字母开头、
  // 仅含字母数字下划线连字符，且不含 7 位以上连续数字。
  const isPrintable = (id: string) =>
    /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(id) && !/\d{7,}/.test(id);
  const human = { subject: '真人账号', calls: 0, tokens: 0, distinct: 0 };
  const system = { subject: '系统任务', calls: 0, tokens: 0, distinct: 0 };
  const systemIds: { id: string; calls: number; tokens: number }[] = [];

  for (const r of rows || []) {
    const id = String(r?.id ?? '');
    const calls = Number(r?.calls || 0);
    const tokens = Number(r?.tokens || 0);
    const bucket = isHuman(id) ? human : system;
    bucket.calls += calls;
    bucket.tokens += tokens;
    bucket.distinct += 1;
    if (isHuman(id)) continue;
    // 非真人一律计数；只有过了白名单的标识才带上原文，其余脱敏后仍可见其存在
    systemIds.push({
      id: isPrintable(id) ? id : id === '' ? '(空)' : '(其他标识)',
      calls,
      tokens,
    });
  }
  systemIds.sort((a, b) => b.calls - a.calls);
  return { bySubject: [human, system], systemIds };
}

/** 爬虫 UA 的 SQL 判据（访问质量与进站来源共用，改一处即两处一致）。只做模式匹配、不落 UA 原文。 */
const BOT_UA_SQL =
  "LOWER(COALESCE(e.ua, '')) REGEXP 'bot|spider|crawl|slurp|headless|python-requests|curl/|wget|scrapy|http-client'";

/**
 * 进站来源的展示名。**这也是一道脱敏边界**：`ref` 来自免登录的 /event/track，
 * 任何人都能塞任意字符串进来，而复盘导出又是免登录的。所以只放行「主机名长相」
 * （小写字母数字连字符、至少一个点、≤64 字符、不含 7 位以上连续数字），
 * 其余一律归「(其他)」；空值是「(无来源)」——直接打开、书签、微信内打开多半如此。
 */
export function landingSourceLabel(raw?: string | null): string {
  const host = String(raw ?? '').trim().toLowerCase().replace(/^www\./, '');
  if (!host) return '(无来源)';
  const isHost =
    host.length <= 64 &&
    /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(host) &&
    !/\d{7,}/.test(host);
  return isHost ? host : '(其他)';
}

/**
 * 注册按站点计数（2026-10-25）。invest-journey 与本站共用 user 表，注册来源由 /user/create
 * 按 Origin 记进 invest 库 user_signup_source（见 common/signupSite，2026-10-23 起）。
 * 没有来源记录的（10/23 之前注册，或那次写入失败）归 unrecorded；未知站点值归 other。只出计数。
 */
export function countSignupSites(
  ids: string[],
  rows: { id?: string | null; site?: string | null }[]
): Record<'agent' | 'invest' | 'preview' | 'local' | 'other' | 'unrecorded', number> {
  const out = { agent: 0, invest: 0, preview: 0, local: 0, other: 0, unrecorded: 0 };
  const siteOf = new Map<string, string>();
  for (const r of rows || []) if (r?.id) siteOf.set(String(r.id), String(r.site || ''));
  for (const id of new Set(ids)) {
    if (!siteOf.has(id)) { out.unrecorded += 1; continue; }
    const site = siteOf.get(id) as string;
    if (site === 'agent' || site === 'invest' || site === 'preview' || site === 'local') out[site] += 1;
    else out.other += 1;
  }
  return out;
}

/**
 * 需要按属性拆开看的埋点（2026-11-01）。events 只给总数，而有些问题只有拆开才答得上：
 * 白屏是发版后旧分包失效（stale）还是网络（network）；提示卡是不是分包错误；Skill 入口是从哪个位置点进来的。
 * 只拆这里列出的（事件, 属性），值也只放行短标识长相（见 propValueLabel）——props 来自免登录的 /event/track。
 */
/** 题卡试点看的事件：打开带题文章 → 答选择题 / 跳到题目 / 看主观题参考答案 / 问 Iris。 */
export const PRACTICE_SUMMARY_EVENTS = [
  'practice_view',
  'practice_answer',
  'practice_jump',
  'practice_open_reveal',
  'practice_essay_iris',
  'practice_ask_iris',
];

export const EVENT_PROP_BREAKDOWN: [string, string, [string, string]?][] = [
  ['chunk_reload', 'kind'],
  ['app_error_card', 'chunk'],
  ['app_error_card', 'kind'],
  // 只看渲染错误（不是分包失败）发生在哪个页面——那是改版代码的 bug，要能定位
  ['app_error_card', 'path', ['kind', 'render']],
  // 渲染错误的报错签名（前端压成 ≤32 位短标识，2026-12-10）：只有路径时查不出是哪条报错
  ['app_error_card', 'sig', ['kind', 'render']],
  ['home_cta_click', 'cta'],
  ['home_cta_click', 'placement'],
  ['skill_entry_click', 'placement'],
  // 会员下单漏斗（2026-12-02）：哪个入口点的开通、卡在哪（未登录 / 缺货 / 报错）、登录后续上了几单
  ['member_cta', 'source'],
  ['member_buy_blocked', 'reason'],
  ['member_buy_resume', 'sku'],
  ['pending_order_bar_click', 'sku'],
  // 微信内打开（前端统一带 wx=1）：看会员页、开通、下单里各有多少人在微信里
  ['page_view', 'wx'],
  ['membership_view', 'wx'],
  ['member_cta', 'wx'],
  ['member_order_create', 'wx'],
];

/**
 * 属性值的展示名：缺失为「(无)」，短标识（字母数字下划线连字符，≤32）原样，其余一律「(其他)」。
 * 属性是 path 时放行站内路径长相（/ 开头，≤80）。
 */
export function propValueLabel(raw?: string | null, prop?: string): string {
  if (raw == null || raw === '' || raw === 'null') return '(无)';
  const v = String(raw);
  const ok =
    prop === 'path' ? /^\/[A-Za-z0-9/_.-]{0,80}$/.test(v) : /^[A-Za-z0-9_-]{1,32}$/.test(v);
  return ok && !/\d{7,}/.test(v) ? v : '(其他)';
}

/**
 * 增长复盘系统（数据口径见 front-end-journey 仓库 docs/growth-review-playbook.md）。
 * 漏斗四层：访问(uv) → 注册 → 破冰付费(pdf/书) → 高价付费(会员/咨询)。
 * 站内数据实时聚合（量级小无需预算表）；站外数据走 growth_stat 手动录入。
 */
@Provide()
export class GrowthService {
  @Inject()
  investDb: InvestDbService;

  @Inject()
  entitlementService: EntitlementService;

  @InjectEntityModel(ArticleViewLogEntity)
  viewLogModel: Repository<ArticleViewLogEntity>;

  @InjectEntityModel(UserEntity)
  userModel: Repository<UserEntity>;

  @InjectEntityModel(OrderEntity)
  orderModel: Repository<OrderEntity>;

  @InjectEntityModel(BookOrderEntity)
  bookOrderModel: Repository<BookOrderEntity>;

  @InjectEntityModel(EventLogEntity)
  eventLogModel: Repository<EventLogEntity>;

  @InjectEntityModel(AiUsageLogEntity)
  aiUsageLogModel: Repository<AiUsageLogEntity>;

  @InjectEntityModel(GrowthStatEntity)
  growthStatModel: Repository<GrowthStatEntity>;

  @InjectEntityModel(GrowthReviewEntity)
  growthReviewModel: Repository<GrowthReviewEntity>;

  @Config('growthInternalUserIds')
  internalUserIds: string[];

  /**
   * 内部/自测账号排除口径：config（GROWTH_INTERNAL_USER_IDS）∪ 调用方额外传入的 id。
   * 返回去重后的手机号数组；所有涉及 userId/phoneNumber 的聚合都据此过滤。
   * 注：event_log.userId 可空（匿名事件），相关查询用
   * `(userId IS NULL OR userId NOT IN (...))`，只剔除指定账号、保留匿名/游客事件。
   */
  private excludedUserIds(extra?: string[]): string[] {
    const merged = [...(this.internalUserIds || []), ...(extra || [])]
      .map((s) => String(s).trim())
      .filter(Boolean);
    return Array.from(new Set(merged));
  }

  /** 某指标最近一次录入值 */
  private async latestStat(metric: string): Promise<{ value: number; statDate: string } | null> {
    const row = await this.growthStatModel.findOne({
      where: { metric },
      order: { statDate: 'DESC' },
    });
    return row ? { value: Number(row.value), statDate: row.statDate } : null;
  }

  /** 时间段内已支付订单的数量与金额（order + book_order 合并） */
  private async paidOrders(since: Date, until?: Date, exclude?: string[]) {
    const ex = this.excludedUserIds(exclude);
    const qb1 = this.orderModel
      .createQueryBuilder('o')
      .select('o.type', 'type')
      .addSelect('COUNT(*)', 'count')
      .addSelect('SUM(o.amount)', 'amount')
      .where(ORDER_REVENUE_CONDITION)
      .andWhere('o.payTime >= :since', { since })
      .groupBy('o.type');
    if (until) qb1.andWhere('o.payTime < :until', { until });
    if (ex.length) qb1.andWhere('o.userId NOT IN (:...ex)', { ex });
    const orders = await qb1.getRawMany();

    const qb2 = this.bookOrderModel
      .createQueryBuilder('b')
      .select('COUNT(*)', 'count')
      .addSelect('SUM(b.amount)', 'amount')
      .where("b.status = 'paid'")
      .andWhere('b.payTime >= :since', { since });
    if (until) qb2.andWhere('b.payTime < :until', { until });
    if (ex.length) qb2.andWhere('b.userId NOT IN (:...ex)', { ex });
    const book = await qb2.getRawOne();

    const byType: Record<string, { count: number; amount: number }> = {};
    for (const r of orders) {
      byType[r.type] = { count: Number(r.count), amount: Number(r.amount || 0) };
    }
    byType.book = { count: Number(book?.count || 0), amount: Number(book?.amount || 0) };
    // 会员 / 加油包（两站共用的 mcp_order，支付宝到账或管理员确认后 status=paid）
    const mcp = await this.mcpPaid(since, until).catch(() => null);
    if (mcp) {
      byType.mcp_plan = mcp.plan;
      byType.mcp_pack = mcp.pack;
    }
    return byType;
  }

  /**
   * mcp_order 已到账订单的过滤条件（会员月卡/年卡 = plan，加油包 = pack）。
   * 排除 1 分钱收款测试单、管理员自己下的单和内部账号（GROWTH_INTERNAL_USER_IDS 按手机号）。
   * 「今天」按库自己的时钟（paid_at 由 NOW() 写入），避免函数与库时区不一致。
   * mcp_order.user_id 是登录态里的 userId（即手机号），关联 user 表要两种都认（同 #166 付费用户视图），
   * 只按 u.id 关联时一行都对不上，管理员 / 内部账号的排除等于没做（2026-11-08 复盘发现）。
   */
  private mcpWhere(since: Date | 'today', until?: Date) {
    const ex = this.excludedUserIds();
    const params: any[] = since === 'today' ? [] : [since];
    let w = `m.status = 'paid' AND m.sku <> 'pay_test' AND ${
      since === 'today' ? 'm.paid_at >= CURDATE()' : 'm.paid_at >= ?'
    } AND (u.role IS NULL OR u.role <> 'admin')`;
    if (until) {
      w += ' AND m.paid_at < ?';
      params.push(until);
    }
    if (ex.length) {
      w += ` AND (u.phoneNumber IS NULL OR u.phoneNumber NOT IN (${ex.map(() => '?').join(',')}))`;
      params.push(...ex);
    }
    return { w, params };
  }

  private async mcpPaid(since: Date | 'today', until?: Date) {
    const { w, params } = this.mcpWhere(since, until);
    const rows: any[] = await this.orderModel.manager.query(
      `SELECT m.sku, COUNT(*) n, COALESCE(SUM(m.amount_cents),0) cents
         FROM mcp_order m LEFT JOIN \`user\` u ON (u.id = m.user_id OR u.phoneNumber = m.user_id)
        WHERE ${w} GROUP BY m.sku`,
      params
    );
    const out = { plan: { count: 0, amount: 0 }, pack: { count: 0, amount: 0 } };
    for (const r of rows) {
      const k = findSku(String(r.sku))?.kind === 'plan' ? 'plan' : 'pack';
      out[k].count += Number(r.n);
      out[k].amount = Number((out[k].amount + Number(r.cents) / 100).toFixed(2));
    }
    return out;
  }

  /**
   * 近 N 天已到账的会员 / 加油包，按商品和到账日期汇总（只有数量和金额，不含订单号、账号）。
   * 起因（2026-12-14）：用量盘点只看了旧 order 表的漏斗，把支付宝会员单漏了，报成「付费 0」。
   * mcp_order 不记订单来自哪个站，sites 按商品的售卖范围给：半年通行证只在 Agent Journey 卖，
   * 会员半年卡只在 Invest 卖，月卡两边都卖（分不出来）。
   */
  async paidBySku(days = 7, exclude?: string[]) {
    void exclude; // 内部账号的排除走 mcpWhere（配置名单 + 管理员），与收款流水同口径
    const since = new Date(Date.now() - days * 86400000);
    const { w, params } = this.mcpWhere(since);
    const rows: any[] = await this.orderModel.manager.query(
      `SELECT m.sku, DATE_FORMAT(m.paid_at, '%Y-%m-%d') d, COUNT(*) n, COALESCE(SUM(m.amount_cents),0) cents
         FROM mcp_order m LEFT JOIN \`user\` u ON (u.id = m.user_id OR u.phoneNumber = m.user_id)
        WHERE ${w} GROUP BY m.sku, d ORDER BY d`,
      params
    );
    const bySku = new Map<string, any>();
    for (const r of rows) {
      const sku = String(r.sku);
      const def = findSku(sku);
      const it =
        bySku.get(sku) ||
        bySku
          .set(sku, {
            sku,
            name: def?.name || sku,
            kind: def?.kind === 'plan' ? 'plan' : 'pack',
            sites: def?.products || ['agent', 'invest'],
            count: 0,
            amount: 0,
            byDay: {} as Record<string, number>,
          })
          .get(sku);
      it.count += Number(r.n);
      it.amount = Number((it.amount + Number(r.cents) / 100).toFixed(2));
      it.byDay[String(r.d)] = (it.byDay[String(r.d)] || 0) + Number(r.n);
    }
    return [...bySku.values()];
  }

  /** 收款流水：最近 N 笔会员/加油包到账 + 今日合计，给个人看板「副业经营」实时展示。 */
  async recentPayments(limit = 10) {
    const { w, params } = this.mcpWhere(new Date('2000-01-01'));
    const rows: any[] = await this.orderModel.manager.query(
      `SELECT m.order_no, m.sku, m.amount_cents, m.paid_at, m.handled_by
         FROM mcp_order m LEFT JOIN \`user\` u ON (u.id = m.user_id OR u.phoneNumber = m.user_id)
        WHERE ${w} ORDER BY m.paid_at DESC LIMIT ?`,
      [...params, Math.min(50, Math.max(1, limit))]
    );
    const today = await this.mcpPaid('today').catch(() => null);
    return {
      today: today
        ? {
            count: today.plan.count + today.pack.count,
            amount: Number((today.plan.amount + today.pack.amount).toFixed(2)),
          }
        : null,
      recent: rows.map(r => ({
        orderNo: r.order_no,
        name: findSku(String(r.sku))?.name || r.sku,
        amount: Number(r.amount_cents) / 100,
        paidAt: r.paid_at,
        via: String(r.handled_by || '').startsWith('alipay:') ? 'alipay' : 'manual',
      })),
    };
  }

  /**
   * 经营概览：销售额与录入成本；兼容派生差额字段，不证明真实现金流。
   */
  async overview(exclude?: string[]) {
    const ex = this.excludedUserIds(exclude);
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

    const byType = await this.paidOrders(monthStart, undefined, exclude);
    const monthRevenue = Object.values(byType).reduce((s, v) => s + v.amount, 0);
    const monthOrderCount = Object.values(byType).reduce((s, v) => s + v.count, 0);

    const [cost, groupMembers, xhsFollowers, manuallyVerifiedPdf] = await Promise.all([
      this.latestStat('monthly_cost'),
      this.latestStat('group_members'),
      this.latestStat('xhs_followers'),
      this.manuallyVerifiedPdfOrders(30, exclude).catch(() => null),
    ]);

    let monthNewUsers = 0;
    try {
      const qb = this.userModel
        .createQueryBuilder('u')
        .where('u.createTime >= :since', { since: monthStart });
      if (ex.length) qb.andWhere('u.phoneNumber NOT IN (:...ex)', { ex });
      monthNewUsers = await qb.getCount();
    } catch {
      /* ignore */
    }

    const monthCost = cost?.value ?? null;
    return {
      month: `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`,
      monthRevenue,
      monthRevenueBasis: 'reported_or_legacy_paid',
      monthOrderCount,
      monthRevenueByType: byType,
      monthManuallyVerifiedPdf: manuallyVerifiedPdf?.month && !manuallyVerifiedPdf.month.error
        ? { ...manuallyVerifiedPdf.month, verificationMethod: 'manual', scope: 'pdf', subsetOfPrimary: true }
        : null,
      monthCost,
      netCashflow: monthCost == null ? null : Number((monthRevenue - monthCost).toFixed(2)),
      netCashflowBasis: 'reported_sales_minus_recorded_cost',
      breakeven: monthCost == null ? null : monthRevenue >= monthCost,
      monthNewUsers,
      groupMembers: groupMembers?.value ?? null,
      groupMembersDate: groupMembers?.statDate ?? null,
      xhsFollowers: xhsFollowers?.value ?? null,
      xhsFollowersDate: xhsFollowers?.statDate ?? null,
    };
  }

  /**
   * 转化漏斗（近 N 天）：uv → 注册 → 破冰付费(pdf+书) → 高价付费(member/consult)。
   * uv 口径 = event_log 里 page_view 事件的去重 userId（游客为 guest:ip）。
   */
  async funnel(days = 30, exclude?: string[]) {
    const since = new Date(Date.now() - days * 86400000);
    const ex = this.excludedUserIds(exclude);

    let uv = 0;
    try {
      const qb = this.eventLogModel
        .createQueryBuilder('e')
        .select('COUNT(DISTINCT e.userId)', 'uv')
        .where("e.event = 'page_view'")
        .andWhere('e.createTime >= :since', { since });
      if (ex.length) qb.andWhere('(e.userId IS NULL OR e.userId NOT IN (:...ex))', { ex });
      const row = await qb.getRawOne();
      uv = Number(row?.uv || 0);
    } catch {
      /* ignore */
    }

    // uvByIp：按去重 IP 数的访问量。**在 2026-09-06 之前，这才是唯一可信的流量读数。**
    // 上面的 uv 数的是去重 userId，而在那天之前游客的 userId 一直落空串——
    // 所有未登录访客被并进同一个桶，UV 实际上只数了登录用户。ip 列从建表起就
    // 一直有值，因此这个口径**对全部历史都成立**，可以直接回看被低估了多少。
    // 修好之后两者会趋同（游客改落 guest:<ip>），但历史段仍以本列为准。
    let uvByIp = 0;
    try {
      const qb = this.eventLogModel
        .createQueryBuilder('e')
        .select('COUNT(DISTINCT e.ip)', 'uv')
        .where("e.event = 'page_view'")
        .andWhere('e.createTime >= :since', { since })
        .andWhere("e.ip IS NOT NULL AND e.ip <> ''");
      if (ex.length) qb.andWhere('(e.userId IS NULL OR e.userId NOT IN (:...ex))', { ex });
      const row = await qb.getRawOne();
      uvByIp = Number(row?.uv || 0);
    } catch {
      /* ignore */
    }

    let signups = 0;
    try {
      const qb = this.userModel
        .createQueryBuilder('u')
        .where('u.createTime >= :since', { since });
      if (ex.length) qb.andWhere('u.phoneNumber NOT IN (:...ex)', { ex });
      signups = await qb.getCount();
    } catch {
      /* ignore */
    }

    // 访问质量：把「151 个 IP」拆成机器人 / 一次性 / 真在翻页三类。
    // uvByIp 一出来就必须配这个——不然只是把一个不可信的数换成另一个：
    // 爬虫会打 page_view（前端路由上报，Googlebot 一类会跑 JS），而
    // 「有流量但零转化」和「根本没流量」是两个完全不同的问题，不能混着答。
    // UA 只做模式匹配、不落任何原文；IP 只出计数。
    const visitQuality = { ips: uvByIp, botIps: 0, singlePageIps: 0, multiPageIps: 0 };
    try {
      const qb = this.eventLogModel
        .createQueryBuilder('e')
        .select('e.ip', 'ip')
        .addSelect('COUNT(*)', 'hits')
        .addSelect(
          `MAX(CASE WHEN ${BOT_UA_SQL} THEN 1 ELSE 0 END)`,
          'bot'
        )
        .where("e.event = 'page_view'")
        .andWhere('e.createTime >= :since', { since })
        .andWhere("e.ip IS NOT NULL AND e.ip <> ''")
        .groupBy('e.ip');
      if (ex.length) qb.andWhere('(e.userId IS NULL OR e.userId NOT IN (:...ex))', { ex });
      for (const r of await qb.getRawMany()) {
        if (Number(r.bot) === 1) visitQuality.botIps += 1;
        else if (Number(r.hits) <= 1) visitQuality.singlePageIps += 1;
        else visitQuality.multiPageIps += 1;
      }
    } catch {
      /* ignore */
    }

    const byType = await this.paidOrders(since, undefined, exclude);
    const icebreaker =
      (byType.pdf?.count || 0) + (byType.book?.count || 0);
    const icebreakerAmount =
      (byType.pdf?.amount || 0) + (byType.book?.amount || 0);
    // 支付宝会员单在 mcp_order 里，旧 order 表看不到；只在 Invest 卖的商品不算进本站漏斗。
    const mcpPlans = ((await this.paidBySku(days, exclude).catch(() => [])) as any[]).filter(
      p => p.kind === 'plan' && p.sites.includes('agent')
    );
    const highValue =
      HIGH_VALUE_ORDER_TYPES.reduce((s, t) => s + (byType[t]?.count || 0), 0) +
      mcpPlans.reduce((s, p) => s + p.count, 0);
    const highValueAmount = Number(
      (
        HIGH_VALUE_ORDER_TYPES.reduce((s, t) => s + (byType[t]?.amount || 0), 0) +
        mcpPlans.reduce((s, p) => s + p.amount, 0)
      ).toFixed(2)
    );

    const rate = (a: number, b: number) =>
      b > 0 ? Number(((a / b) * 100).toFixed(2)) : null;

    return {
      days,
      // 三类之和 = countByIp。multiPageIps 是「翻过不止一页的非爬虫 IP」，
      // 最接近「真人访客」；singlePageIps 里混着一次性访问与不带 bot 特征的抓取。
      visitQuality,
      stages: [
        { key: 'visit', label: '访问 UV', count: uv, countByIp: uvByIp },
        { key: 'signup', label: '注册', count: signups, rateFromPrev: rate(signups, uvByIp || uv) },
        {
          key: 'icebreaker',
          label: '破冰付费(PDF/书)',
          count: icebreaker,
          amount: icebreakerAmount,
          rateFromPrev: rate(icebreaker, signups),
        },
        {
          key: 'highValue',
          label: '高价付费(会员/咨询)',
          count: highValue,
          amount: highValueAmount,
          rateFromPrev: rate(highValue, icebreaker),
        },
      ],
    };
  }


  /**
   * 注册来源体检（近 N 天）——纯聚合，**不返回任何手机号/昵称等个人信息**。
   *
   * 起因（2026-08-30 复盘）：近 30 天注册 45 人，而同期 page_view UV 只有 7、
   * signup_success 埋点只有 4 条。漏斗把「注册/UV」算成 642% 却没人能说清这 45 人
   * 是谁——前端唯一的注册入口 loginModal 成功后必发 signup_success，因此绝大多数
   * 注册没走前端。可能是共用 user 表的另一个前端（invest-journey），也可能是脚本
   * 批量注册；两者的处置完全相反，**不能靠猜**。8/16 已立过规矩：引用漏斗事件前
   * 先确认它的触发条件，n=1 时连事件语义都可能是错的。
   *
   * 判据（按信息量排序）：
   * - burst.maxPerMinute / minutesUsed：真人注册散落在各分钟里；脚本会挤在同一分钟。
   * - silent：注册后完全没有事件/AI/阅读记录的人数。真人注册即带 page_view。
   * - signupSuccessEvents vs signups：差额就是「没走本站前端」的注册数。
   */
  async signupAudit(days = 30, exclude?: string[]) {
    const since = new Date(Date.now() - days * 86400000);
    const ex = this.excludedUserIds(exclude);

    const newUsers = async () => {
      const qb = this.userModel
        .createQueryBuilder('u')
        .select('u.phoneNumber', 'id')
        .addSelect("DATE_FORMAT(u.createTime, '%Y-%m-%d')", 'day')
        .addSelect("DATE_FORMAT(u.createTime, '%Y-%m-%d %H:%i')", 'minute')
        .addSelect('u.nickName', 'nickName')
        .where('u.createTime >= :since', { since });
      if (ex.length) qb.andWhere('u.phoneNumber NOT IN (:...ex)', { ex });
      return qb.getRawMany();
    };

    let rows: any[] = [];
    try {
      rows = await newUsers();
    } catch {
      return { days, error: 'query_failed' };
    }

    const ids = rows.map((r) => String(r.id)).filter(Boolean);
    const signups = rows.length;

    // 按天 / 按分钟聚合（分钟串不含个人信息，只用来看是否挤成一簇）
    const dayMap: Record<string, number> = {};
    const minuteMap: Record<string, number> = {};
    let autoNickname = 0;
    for (const r of rows) {
      dayMap[r.day] = (dayMap[r.day] || 0) + 1;
      minuteMap[r.minute] = (minuteMap[r.minute] || 0) + 1;
      // 沿用系统默认昵称（旧「用户_HHMMSS」或 11/30 起的词库名）
      if (isSystemNickName(r.nickName)) autoNickname += 1;
    }
    const byDay = Object.keys(dayMap)
      .sort()
      .map((date) => ({ date, count: dayMap[date] }));
    const minuteEntries = Object.entries(minuteMap).sort((a, b) => b[1] - a[1]);

    // 注册后是否留下过任何痕迹（三张表任一有记录即算「活过」）
    const distinctIn = async (
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      model: Repository<any>,
      alias: string,
      col = 'userId'
    ): Promise<Set<string>> => {
      if (!ids.length) return new Set();
      try {
        const raw = await model
          .createQueryBuilder(alias)
          .select(`${alias}.${col}`, 'id')
          .where(`${alias}.${col} IN (:...ids)`, { ids })
          .groupBy(`${alias}.${col}`)
          .getRawMany();
        return new Set(raw.map((r) => String(r.id)));
      } catch {
        return new Set();
      }
    };

    const [eventUsers, aiUsers] = await Promise.all([
      distinctIn(this.eventLogModel, 'e'),
      distinctIn(this.aiUsageLogModel, 'a'),
    ]);
    const alive = new Set<string>([...eventUsers, ...aiUsers]);

    const bySite = await this.signupSites(ids);

    let signupSuccessEvents = 0;
    try {
      const qb = this.eventLogModel
        .createQueryBuilder('e')
        .where("e.event = 'signup_success'")
        .andWhere('e.createTime >= :since', { since });
      if (ex.length) qb.andWhere('(e.userId IS NULL OR e.userId NOT IN (:...ex))', { ex });
      signupSuccessEvents = await qb.getCount();
    } catch {
      /* ignore */
    }

    return {
      days,
      signups,
      byDay,
      burst: {
        minutesUsed: minuteEntries.length,
        maxPerMinute: minuteEntries[0]?.[1] || 0,
        topMinutes: minuteEntries.slice(0, 5).map(([minute, count]) => ({ minute, count })),
      },
      // 注册后有过埋点事件 / AI 调用的人数；silent = 注册完毫无痕迹
      withEvent: eventUsers.size,
      withAiCall: aiUsers.size,
      silent: signups - alive.size,
      // 本站前端注册成功埋点数；与 signups 的差额 = 没走本站前端的注册
      signupSuccessEvents,
      notFromThisFrontend: Math.max(0, signups - signupSuccessEvents),
      autoNickname,
      // 按注册站点拆分（见 countSignupSites）；查不到 invest 库时为 null，不伪造为零
      bySite,
    };
  }

  /** 查 invest 库的注册来源（3 秒放弃，失败返回 null，不拖慢也不打断导出）。 */
  private async signupSites(ids: string[]) {
    if (!ids.length) return countSignupSites([], []);
    try {
      const rows = await Promise.race([
        this.investDb.q(
          `SELECT user_id AS id, site FROM user_signup_source WHERE user_id IN (${ids.map(() => '?').join(',')})`,
          ids
        ),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 3000)),
      ]);
      return countSignupSites(ids, rows as any[]);
    } catch {
      return null;
    }
  }


  /**
   * AI 用量拆解（近 N 天）——纯聚合，**不输出任何手机号**。
   *
   * 起因（2026-09-06 复盘）：本周站内 UV 只有 2、埋点事件一条没有、注册 0，
   * 而 aiCalls 从 1106 涨到 1143（+37）、token 从 78.3 万涨到 82.3 万（+4 万）。
   * 北极星是「月收入 ≥ 月成本」，token 又是唯一会自己长的可变成本，却没有任何
   * 数据能回答「这 37 次是谁打的、烧在哪个功能上」。
   *
   * 主体分类只看形态，不外泄标识：11 位纯数字＝真人账号（userId 就是手机号），
   * 其余是系统任务标识。**只有系统任务标识会被原样列出**（eval-bot / review /
   * plan-ai 这类），真人一侧永远只给计数。
   *
   * 注意 module 列目前区分度很低：completeRaw(system, user, 'review') 的第三个参数
   * 是 userId 不是 module，module 被写死成 'eval'——所以 review / plan-ai / coach-plan
   * 三条链路都堆在同一个 module 下，只能从 bySubject 的标识把它们分开。
   */
  async aiUsage(days = 30, exclude?: string[]) {
    const since = new Date(Date.now() - days * 86400000);
    const ex = this.excludedUserIds(exclude);

    const base = () => {
      const qb = this.aiUsageLogModel
        .createQueryBuilder('u')
        .where('u.createTime >= :since', { since });
      if (ex.length) qb.andWhere('u.userId NOT IN (:...ex)', { ex });
      return qb;
    };

    try {
      const totalRow = await base()
        .select('COUNT(*)', 'calls')
        .addSelect('COALESCE(SUM(u.tokenUsed), 0)', 'tokens')
        .getRawOne();

      const moduleRows = await base()
        .select('u.module', 'module')
        .addSelect('COUNT(*)', 'calls')
        .addSelect('COALESCE(SUM(u.tokenUsed), 0)', 'tokens')
        .groupBy('u.module')
        .orderBy('calls', 'DESC')
        .getRawMany();

      const subjectRows = await base()
        .select('u.userId', 'id')
        .addSelect('COUNT(*)', 'calls')
        .addSelect('COALESCE(SUM(u.tokenUsed), 0)', 'tokens')
        .groupBy('u.userId')
        .getRawMany();

      const { bySubject, systemIds } = classifyAiSubjects(subjectRows);

      return {
        days,
        calls: Number(totalRow?.calls || 0),
        tokens: Number(totalRow?.tokens || 0),
        byModule: moduleRows.map((r) => ({
          module: r.module || '(未标注)',
          calls: Number(r.calls || 0),
          tokens: Number(r.tokens || 0),
        })),
        bySubject,
        systemIds: systemIds.slice(0, 20),
      };
    } catch {
      return { days, error: 'query_failed' };
    }
  }


  /** 项目实战在线试用用量（按项目、场景、拒绝原因；按人只出名次与占比）。 */
  async trialUsage(days = 7, exclude?: string[]) {
    const since = new Date(Date.now() - days * 86400000);
    const ex = this.excludedUserIds(exclude);
    try {
      const qb = this.eventLogModel
        .createQueryBuilder('e')
        .select(['e.userId', 'e.event', 'e.props', 'e.createTime'])
        .where('e.event IN (:...events)', { events: ['project_trial_run', 'project_trial_denied'] })
        .andWhere('e.createTime >= :since', { since })
        .orderBy('e.id', 'DESC')
        .take(5000);
      if (ex.length) qb.andWhere('(e.userId IS NULL OR e.userId NOT IN (:...ex))', { ex });
      const rows = await qb.getMany();
      return {
        days,
        truncated: rows.length >= 5000,
        ...summarizeTrialUsage(
          rows.map((r) => ({
            userId: r.userId, event: r.event, props: r.props,
            // 按北京时间归日，和每日上限的口径一致
            day: new Date(new Date(r.createTime).getTime() + 8 * 3600000).toISOString().slice(0, 10),
          }))
        ),
      };
    } catch {
      return { days, error: 'query_failed' };
    }
  }


  /** 资料订单聚合：自报、人工核实和未核实历史 paid 分列，不改变下载资格。 */
  private async orderTotals(condition: string, params: Record<string, any>, days: number, exclude?: string[]) {
    const ex = this.excludedUserIds(exclude);
    const now = new Date();
    const windowSince = new Date(Date.now() - days * 86400000);
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const agg = async (since: Date) => {
      try {
        const qb = this.orderModel
          .createQueryBuilder('o')
          .select('COUNT(*)', 'count')
          .addSelect('COALESCE(SUM(o.amount), 0)', 'amount')
          .addSelect('COUNT(DISTINCT o.userId)', 'buyers')
          .where(condition, params)
          .andWhere('o.payTime >= :since', { since });
        if (ex.length) qb.andWhere('o.userId NOT IN (:...ex)', { ex });
        const r = await qb.getRawOne();
        return { count: Number(r?.count || 0), amount: Number(r?.amount || 0), buyers: Number(r?.buyers || 0) };
      } catch {
        return { count: 0, amount: 0, buyers: 0, error: 'query_failed' };
      }
    };
    const [window, month] = await Promise.all([agg(windowSince), agg(monthStart)]);
    return { days, window, month };
  }

  /** 保留 bd0666d 自报订单总数/金额；人工核实后仍计入，不从主指标移走。 */
  async selfReportedOrders(days = 30, exclude?: string[]) {
    const totals = await this.orderTotals("o.status = 'self_reported'", {}, days, exclude);
    return { ...totals, countedAsRevenue: false };
  }

  /** 现有增长页的当前 PDF 自报日趋势与订单归因；不改既有主统计。 */
  async pdfSales(days = 30) {
    const window = pdfSalesWindow(days);
    const rows = await this.orderModel.createQueryBuilder('o')
      .select(['o.id', 'o.userId', 'o.orderNo', 'o.type', 'o.amount', 'o.payTime', 'o.status', 'o.channel'])
      .where('o.type = :type', { type: 'pdf' })
      .andWhere('o.orderNo LIKE :prefix', { prefix: 'PDF-%' })
      // 窗口内候选的所有副本一起读取；窗口外首次声明/失效状态也参与去重。
      .andWhere(qb => `EXISTS ${qb.subQuery().select('1').from(OrderEntity, 'candidate')
        .where('candidate.type = :type')
        .andWhere('candidate.orderNo = o.orderNo')
        .andWhere('candidate.payTime >= :start AND candidate.payTime <= :end').getQuery()}`)
      .setParameters({ start: window.start, end: window.end })
      .orderBy('o.payTime', 'ASC').take(20001).getMany();
    if (rows.length > 20000) throw new httpError.ServiceUnavailableError('本期记录过多，请缩短时间范围后重试');
    return buildPdfSalesReport({ orders: rows, days: window.days, now: window.end, excludedUserIds: this.excludedUserIds() });
  }

  /** 明确命名的人工核实子集；已在主统计内，不可重复加总。 */
  async manuallyVerifiedPdfOrders(days = 30, exclude?: string[]) {
    const totals = await this.orderTotals("o.type = 'pdf' AND o.status IN ('self_reported', 'paid') AND o.bankVerified = :bankVerified", { bankVerified: true }, days, exclude);
    return { ...totals, subsetOfPrimary: true, verificationMethod: 'manual' };
  }

  async unverifiedSelfReportedPdfOrders(days = 30, exclude?: string[]) {
    const totals = await this.orderTotals("o.type = 'pdf' AND o.status = 'self_reported' AND COALESCE(o.bankVerified, 0) = :bankVerified", { bankVerified: false }, days, exclude);
    return { ...totals, subsetOfPrimary: true };
  }

  /** 历史 paid 保留主统计，但不能凭状态推定已人工核实。 */
  async legacyPaidPdfOrders(days = 30, exclude?: string[]) {
    const totals = await this.orderTotals("o.type = 'pdf' AND o.status = 'paid' AND COALESCE(o.bankVerified, 0) = :bankVerified", { bankVerified: false }, days, exclude);
    return { ...totals, subsetOfPrimary: true, manuallyVerified: false };
  }

  /**
   * 访问路径分布（近 N 天）：page_view 按 props.path 归并，按去重 IP 排序。
   *
   * 用来回答「访客到底去了哪」——比如 ¥9.9 资料放在 /services，有没有人走到那一页。
   * 路径是站内路由，不是个人信息；IP 只出去重计数。
   */
  async topPaths(days = 30, exclude?: string[], limit = 15) {
    const since = new Date(Date.now() - days * 86400000);
    const ex = this.excludedUserIds(exclude);
    try {
      const pathExpr = "JSON_UNQUOTE(JSON_EXTRACT(e.props, '$.path'))";
      const qb = this.eventLogModel
        .createQueryBuilder('e')
        .select(pathExpr, 'path')
        .addSelect('COUNT(DISTINCT e.ip)', 'visitors')
        .addSelect('COUNT(*)', 'views')
        .where("e.event = 'page_view'")
        .andWhere('e.createTime >= :since', { since })
        .andWhere("e.ip IS NOT NULL AND e.ip <> ''")
        .groupBy(pathExpr)
        .orderBy('visitors', 'DESC')
        .limit(limit);
      if (ex.length) qb.andWhere('(e.userId IS NULL OR e.userId NOT IN (:...ex))', { ex });
      const rows = await qb.getRawMany();
      return {
        days,
        list: rows.map((r) => ({
          path: String(r.path ?? '(未知)').slice(0, 120),
          visitors: Number(r.visitors || 0),
          views: Number(r.views || 0),
        })),
      };
    } catch {
      return { days, list: [], error: 'query_failed' };
    }
  }

  /**
   * 题卡使用情况（近 N 天）：按模块统计打开带题文章、答题、看参考答案、问 Iris 的人数，
   * 知识点模块再按文章拆「打开 / 答题」人数。用来判断题卡试点值不值得铺开。
   * 只出计数和文章 key，不出用户。
   */
  async practiceSummary(days = 14, exclude?: string[]) {
    const since = new Date(Date.now() - days * 86400000);
    const ex = this.excludedUserIds(exclude);
    // practice_open_reveal 只带 key（module:articleKey:题号），其余事件带 module / articleKey
    const moduleExpr =
      "COALESCE(JSON_UNQUOTE(JSON_EXTRACT(e.props, '$.module')), SUBSTRING_INDEX(JSON_UNQUOTE(JSON_EXTRACT(e.props, '$.key')), ':', 1))";
    const articleExpr =
      "COALESCE(JSON_UNQUOTE(JSON_EXTRACT(e.props, '$.articleKey')), SUBSTRING_INDEX(SUBSTRING_INDEX(JSON_UNQUOTE(JSON_EXTRACT(e.props, '$.key')), ':', 2), ':', -1))";
    const events = PRACTICE_SUMMARY_EVENTS;
    try {
      const byModule = this.eventLogModel
        .createQueryBuilder('e')
        .select(moduleExpr, 'module')
        .addSelect('e.event', 'event')
        .addSelect('COUNT(*)', 'count')
        .addSelect('COUNT(DISTINCT e.userId)', 'users')
        .where('e.event IN (:...events)', { events })
        .andWhere('e.createTime >= :since', { since })
        .groupBy(moduleExpr)
        .addGroupBy('e.event');
      const byArticle = this.eventLogModel
        .createQueryBuilder('e')
        .select(articleExpr, 'article')
        .addSelect('e.event', 'event')
        .addSelect('COUNT(DISTINCT e.userId)', 'users')
        .where('e.event IN (:...events)', { events: ['practice_view', 'practice_answer', 'practice_open_reveal'] })
        .andWhere(`${moduleExpr} = 'knowledge'`)
        .andWhere('e.createTime >= :since', { since })
        .groupBy(articleExpr)
        .addGroupBy('e.event');
      if (ex.length) {
        byModule.andWhere('(e.userId IS NULL OR e.userId NOT IN (:...ex))', { ex });
        byArticle.andWhere('(e.userId IS NULL OR e.userId NOT IN (:...ex))', { ex });
      }
      const [moduleRows, articleRows] = await Promise.all([byModule.getRawMany(), byArticle.getRawMany()]);
      const modules: Record<string, Record<string, { count: number; users: number }>> = {};
      for (const r of moduleRows) {
        const m = String(r.module ?? '(无)');
        (modules[m] ??= {})[r.event] = { count: Number(r.count || 0), users: Number(r.users || 0) };
      }
      const articles: Record<string, Record<string, number>> = {};
      for (const r of articleRows) {
        const a = String(r.article ?? '(无)').slice(0, 120);
        (articles[a] ??= {})[r.event] = Number(r.users || 0);
      }
      return { days, events, modules, knowledgeArticles: articles };
    } catch {
      return { days, events, modules: {}, knowledgeArticles: {}, error: 'query_failed' };
    }
  }

  /** 按属性拆分的埋点计数（拆哪些见 EVENT_PROP_BREAKDOWN）。人数按 userId 去重（游客为 guest:ip）。 */
  async eventBreakdown(days = 7, exclude?: string[]) {
    const since = new Date(Date.now() - days * 86400000);
    const ex = this.excludedUserIds(exclude);
    const list = await Promise.all(
      EVENT_PROP_BREAKDOWN.map(async ([event, prop, filter]) => {
        try {
          const valExpr = `JSON_UNQUOTE(JSON_EXTRACT(e.props, '$.${prop}'))`;
          const qb = this.eventLogModel
            .createQueryBuilder('e')
            .select(valExpr, 'value')
            .addSelect('COUNT(*)', 'count')
            .addSelect('COUNT(DISTINCT e.userId)', 'users')
            .where('e.event = :event', { event })
            .andWhere('e.createTime >= :since', { since })
            .groupBy(valExpr);
          if (filter)
            qb.andWhere(`JSON_UNQUOTE(JSON_EXTRACT(e.props, '$.${filter[0]}')) = :fv`, { fv: filter[1] });
          if (ex.length) qb.andWhere('(e.userId IS NULL OR e.userId NOT IN (:...ex))', { ex });
          const merged = new Map<string, { value: string; count: number; users: number }>();
          for (const r of await qb.getRawMany()) {
            const value = propValueLabel(r.value, prop);
            const m = merged.get(value) || { value, count: 0, users: 0 };
            m.count += Number(r.count || 0);
            m.users += Number(r.users || 0);
            merged.set(value, m);
          }
          return {
            event,
            prop,
            ...(filter ? { where: `${filter[0]}=${filter[1]}` } : {}),
            values: [...merged.values()].sort((a, b) => b.count - a.count),
          };
        } catch {
          return { event, prop, values: [], error: 'query_failed' };
        }
      })
    );
    return { days, list };
  }

  /** 邀请裂变漏斗汇总（口径见 ./referralSummary）。 */
  async referralSummary(days = 7, exclude?: string[]) {
    return referralSummary(
      (sql, params) => this.eventLogModel.manager.query(sql, params),
      days,
      this.excludedUserIds(exclude)
    );
  }

  /** Skill / MCP 开发者服务的经营汇总（口径见 ./skillSummary）。 */
  async skillSummary(days = 7, exclude?: string[]) {
    return skillSummary(
      (sql, params) => this.eventLogModel.manager.query(sql, params),
      days,
      this.excludedUserIds(exclude)
    );
  }

  /**
   * 服务弹框打开，按弹框名（2026-10-18 起有事件）：「/services 访客 → 打开资料弹框 → 声明支付」
   * 的中间一步。events 只给总数，看不出开的是哪个；这里按 props.name 拆，只放行已知弹框名。
   */
  async serviceModalOpens(days = 30, exclude?: string[]) {
    const since = new Date(Date.now() - days * 86400000);
    const ex = this.excludedUserIds(exclude);
    try {
      const nameExpr = "JSON_UNQUOTE(JSON_EXTRACT(e.props, '$.name'))";
      const qb = this.eventLogModel
        .createQueryBuilder('e')
        .select(nameExpr, 'name')
        .addSelect('COUNT(*)', 'opens')
        .addSelect('COUNT(DISTINCT e.userId)', 'users')
        .where("e.event = 'services_modal_open'")
        .andWhere('e.createTime >= :since', { since })
        .groupBy(nameExpr);
      if (ex.length) qb.andWhere('(e.userId IS NULL OR e.userId NOT IN (:...ex))', { ex });
      const known = new Set(['member', 'join', 'materials', 'consult']);
      const merged = new Map<string, { name: string; opens: number; users: number }>();
      for (const r of await qb.getRawMany()) {
        const name = known.has(String(r.name)) ? String(r.name) : '(其他)';
        const m = merged.get(name) || { name, opens: 0, users: 0 };
        m.opens += Number(r.opens || 0);
        m.users += Number(r.users || 0);
        merged.set(name, m);
      }
      return { days, list: [...merged.values()].sort((a, b) => b.users - a.users || b.opens - a.opens) };
    } catch {
      return { days, list: [], error: 'query_failed' };
    }
  }

  /**
   * 进站来源（2026-10-18 起有数）：渠道表只认 `?ch=`，没带标记的访客（至今是全部）从哪来
   * 一直看不见。前端每次整页加载的第一条 page_view 带 `props.ref`＝document.referrer 的
   * 主机名（同站或无来源为空串），之后的路由切换不带——所以「带 ref 的 page_view」就是一次进站。
   * 访客按 IP 去重，爬虫 UA 单列 botVisitors；只出主机名与计数（展示名见 landingSourceLabel）。
   */
  async landingSources(days = 30, exclude?: string[], limit = 15) {
    const since = new Date(Date.now() - days * 86400000);
    const ex = this.excludedUserIds(exclude);
    try {
      const refExpr = "JSON_UNQUOTE(JSON_EXTRACT(e.props, '$.ref'))";
      const qb = this.eventLogModel
        .createQueryBuilder('e')
        .select(refExpr, 'host')
        .addSelect(`COUNT(DISTINCT CASE WHEN ${BOT_UA_SQL} THEN NULL ELSE e.ip END)`, 'visitors')
        .addSelect(`COUNT(DISTINCT CASE WHEN ${BOT_UA_SQL} THEN e.ip ELSE NULL END)`, 'botVisitors')
        .addSelect('COUNT(*)', 'landings')
        .where("e.event = 'page_view'")
        .andWhere("JSON_EXTRACT(e.props, '$.ref') IS NOT NULL")
        .andWhere('e.createTime >= :since', { since })
        .andWhere("e.ip IS NOT NULL AND e.ip <> ''")
        .groupBy(refExpr);
      if (ex.length) qb.andWhere('(e.userId IS NULL OR e.userId NOT IN (:...ex))', { ex });
      const rows = await qb.getRawMany();
      // 同一展示名（如 www. 与裸域）合并；访客数相加是上限（同一 IP 可能两边都有）
      const merged = new Map<string, { source: string; visitors: number; botVisitors: number; landings: number }>();
      for (const r of rows) {
        const source = landingSourceLabel(r.host);
        const m = merged.get(source) || { source, visitors: 0, botVisitors: 0, landings: 0 };
        m.visitors += Number(r.visitors || 0);
        m.botVisitors += Number(r.botVisitors || 0);
        m.landings += Number(r.landings || 0);
        merged.set(source, m);
      }
      const list = [...merged.values()]
        .sort((a, b) => b.visitors - a.visitors || b.landings - a.landings)
        .slice(0, limit);
      return { days, list };
    } catch {
      return { days, list: [], error: 'query_failed' };
    }
  }

  /**
   * 渠道拆解（近 N 天）：每个渠道的 uv + 关键转化事件计数。
   * 渠道来源于前端首触归因（?ch= 参数落 localStorage 后随埋点上报）。
   */
  /**
   * 一条路漏斗（PRD-08）：测评→领计划→领题→方案→交作业→评审→分享→付费 的分层转化。
   * 每层按 distinct userId 计数；付费取会员订单。
   */
  async pathFunnel(days = 30, exclude?: string[]) {
    const since = new Date(Date.now() - days * 86400000);
    const ex = this.excludedUserIds(exclude);
    const STEPS: { key: string; label: string; event?: string }[] = [
      { key: 'visit', label: '访问', event: 'page_view' },
      { key: 'assess', label: '测评完成', event: 'onboarding_assess_done' },
      { key: 'plan', label: '领计划', event: 'plan_generate_done' },
      { key: 'claim', label: '领题', event: 'mission_claim' },
      { key: 'planSubmit', label: '指挥方案', event: 'mission_plan_submit' },
      { key: 'submit', label: '交作业', event: 'mission_submit' },
      { key: 'review', label: '评审完成', event: 'review_done' },
      { key: 'share', label: '分享回流', event: 'portfolio_view' },
    ];
    const counts: Record<string, number> = {};
    for (const s of STEPS) {
      try {
        const qb = this.eventLogModel
          .createQueryBuilder('e')
          .select('COUNT(DISTINCT e.userId)', 'c')
          .where('e.event = :ev', { ev: s.event })
          .andWhere('e.createTime >= :since', { since });
        if (ex.length) qb.andWhere('(e.userId IS NULL OR e.userId NOT IN (:...ex))', { ex });
        const row = await qb.getRawOne();
        counts[s.key] = Number(row?.c || 0);
      } catch {
        counts[s.key] = 0;
      }
    }
    // 付费（会员订单）
    let paid = 0;
    try {
      const byType = await this.paidOrders(since, undefined, exclude);
      paid = byType.member?.count || 0;
    } catch {
      /* ignore */
    }

    const rate = (a: number, b: number) => (b > 0 ? Number(((a / b) * 100).toFixed(2)) : null);
    const steps = STEPS.map((s) => ({ key: s.key, label: s.label, count: counts[s.key] }));
    steps.push({ key: 'paid', label: '付费', count: paid });
    // 相邻转化率
    const withRates = steps.map((s, i) => ({
      ...s,
      rateFromPrev: i === 0 ? null : rate(s.count, steps[i - 1].count),
    }));
    return { days, steps: withRates };
  }

  async channels(days = 30, exclude?: string[]) {
    const since = new Date(Date.now() - days * 86400000);
    const ex = this.excludedUserIds(exclude);
    const CONVERSION_EVENTS = [
      'group_hint_click',
      'group_qr_view',
      'wechat_qr_view',
      'pay_flow_start',
      'pay_qr_show',
      'pay_done_click',
      'member_purchase',
      'signup_success',
    ];
    try {
      const uvQb = this.eventLogModel
        .createQueryBuilder('e')
        .select("COALESCE(e.channel, '(未标记)')", 'channel')
        .addSelect('COUNT(DISTINCT e.userId)', 'uv')
        .where("e.event = 'page_view'")
        .andWhere('e.createTime >= :since', { since })
        .groupBy("COALESCE(e.channel, '(未标记)')")
        .orderBy('uv', 'DESC');
      if (ex.length) uvQb.andWhere('(e.userId IS NULL OR e.userId NOT IN (:...ex))', { ex });
      const uvRows = await uvQb.getRawMany();

      const convQb = this.eventLogModel
        .createQueryBuilder('e')
        .select("COALESCE(e.channel, '(未标记)')", 'channel')
        .addSelect('e.event', 'event')
        .addSelect('COUNT(*)', 'count')
        .where('e.event IN (:...events)', { events: CONVERSION_EVENTS })
        .andWhere('e.createTime >= :since', { since })
        .groupBy("COALESCE(e.channel, '(未标记)')")
        .addGroupBy('e.event');
      if (ex.length) convQb.andWhere('(e.userId IS NULL OR e.userId NOT IN (:...ex))', { ex });
      const convRows = await convQb.getRawMany();

      const map: Record<string, any> = {};
      for (const r of uvRows) {
        map[r.channel] = { channel: r.channel, uv: Number(r.uv), events: {} };
      }
      for (const r of convRows) {
        map[r.channel] = map[r.channel] || { channel: r.channel, uv: 0, events: {} };
        map[r.channel].events[r.event] = Number(r.count);
      }
      return { days, conversionEvents: CONVERSION_EVENTS, list: Object.values(map) };
    } catch {
      return { days, conversionEvents: CONVERSION_EVENTS, list: [] };
    }
  }

  /** 日趋势（近 N 天）：uv + 当日已支付金额，给折线图用 */
  async daily(days = 30, exclude?: string[]) {
    const since = new Date(Date.now() - days * 86400000);
    const ex = this.excludedUserIds(exclude);
    const fmt = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
        d.getDate()
      ).padStart(2, '0')}`;

    const byDate: Record<
      string,
      { date: string; uv: number; uvByIp: number; revenue: number }
    > = {};
    for (let i = days - 1; i >= 0; i--) {
      const d = fmt(new Date(Date.now() - i * 86400000));
      byDate[d] = { date: d, uv: 0, uvByIp: 0, revenue: 0 };
    }

    try {
      const uvQb = this.eventLogModel
        .createQueryBuilder('e')
        .select('DATE(e.createTime)', 'date')
        .addSelect('COUNT(DISTINCT e.userId)', 'uv')
        .where("e.event = 'page_view'")
        .andWhere('e.createTime >= :since', { since })
        .groupBy('DATE(e.createTime)');
      if (ex.length) uvQb.andWhere('(e.userId IS NULL OR e.userId NOT IN (:...ex))', { ex });
      const uvRows = await uvQb.getRawMany();
      for (const r of uvRows) {
        const d = fmt(new Date(r.date));
        if (byDate[d]) byDate[d].uv = Number(r.uv);
      }
    } catch {
      /* ignore */
    }

    // 日趋势也要按 IP 出一条（同 funnel.countByIp 的理由）。只补 uv 不补这里，
    // manager 的曲线会继续画每天 1~2，而漏斗写着一周 27——同一块看板两个数打架，
    // 比只有一个错数更糟。
    try {
      const ipQb = this.eventLogModel
        .createQueryBuilder('e')
        .select('DATE(e.createTime)', 'date')
        .addSelect('COUNT(DISTINCT e.ip)', 'uv')
        .where("e.event = 'page_view'")
        .andWhere('e.createTime >= :since', { since })
        .andWhere("e.ip IS NOT NULL AND e.ip <> ''")
        .groupBy('DATE(e.createTime)');
      if (ex.length) ipQb.andWhere('(e.userId IS NULL OR e.userId NOT IN (:...ex))', { ex });
      for (const r of await ipQb.getRawMany()) {
        const d = fmt(new Date(r.date));
        if (byDate[d]) byDate[d].uvByIp = Number(r.uv);
      }
    } catch {
      /* ignore */
    }

    try {
      const revQb = this.orderModel
        .createQueryBuilder('o')
        .select('DATE(o.payTime)', 'date')
        .addSelect('SUM(o.amount)', 'amount')
        .where(ORDER_REVENUE_CONDITION)
        .andWhere('o.payTime >= :since', { since })
        .groupBy('DATE(o.payTime)');
      if (ex.length) revQb.andWhere('o.userId NOT IN (:...ex)', { ex });
      const revRows = await revQb.getRawMany();
      const bookQb = this.bookOrderModel
        .createQueryBuilder('b')
        .select('DATE(b.payTime)', 'date')
        .addSelect('SUM(b.amount)', 'amount')
        .where("b.status = 'paid'")
        .andWhere('b.payTime >= :since', { since })
        .groupBy('DATE(b.payTime)');
      if (ex.length) bookQb.andWhere('b.userId NOT IN (:...ex)', { ex });
      const bookRows = await bookQb.getRawMany();
      for (const r of [...revRows, ...bookRows]) {
        const d = fmt(new Date(r.date));
        if (byDate[d]) byDate[d].revenue += Number(r.amount || 0);
      }
    } catch {
      /* ignore */
    }

    return { days, revenueBasis: 'reported_or_legacy_paid', list: Object.values(byDate) };
  }

  /** 手动指标：按日期+指标名 upsert */
  async upsertStat(p: { statDate: string; metric: string; value: number; note?: string }) {
    if (!p.statDate || !p.metric || p.value == null) {
      return { success: false, message: 'statDate / metric / value 必填' };
    }
    const exist = await this.growthStatModel.findOne({
      where: { statDate: p.statDate, metric: p.metric },
    });
    if (exist) {
      await this.growthStatModel.update(exist.id, { value: p.value, note: p.note ?? exist.note });
      return { success: true, message: '已更新' };
    }
    await this.growthStatModel.save(
      this.growthStatModel.create({
        statDate: p.statDate,
        metric: p.metric,
        value: p.value,
        note: p.note,
      })
    );
    return { success: true, message: '已录入' };
  }

  /** 手动指标序列（复盘页表格/趋势用） */
  async listStats(p: { metric?: string; days?: number }) {
    const qb = this.growthStatModel.createQueryBuilder('s');
    if (p.metric) qb.andWhere('s.metric = :metric', { metric: p.metric });
    if (p.days) {
      const since = new Date(Date.now() - p.days * 86400000);
      const sinceStr = since.toISOString().slice(0, 10);
      qb.andWhere('s.statDate >= :sinceStr', { sinceStr });
    }
    const list = await qb.orderBy('s.statDate', 'DESC').addOrderBy('s.metric', 'ASC').take(200).getMany();
    return { list };
  }

  async deleteStat(id: number) {
    await this.growthStatModel.delete(id);
    return { success: true };
  }

  /** 复盘记录 CRUD */
  async saveReview(p: { id?: number; period: string; title: string; content: string; status?: string }) {
    if (!p.period || !p.title || !p.content) {
      return { success: false, message: 'period / title / content 必填' };
    }
    if (p.id) {
      await this.growthReviewModel.update(p.id, {
        period: p.period,
        title: p.title,
        content: p.content,
        status: p.status || 'done',
      });
      return { success: true, message: '已更新' };
    }
    const saved = await this.growthReviewModel.save(
      this.growthReviewModel.create({
        period: p.period,
        title: p.title,
        content: p.content,
        status: p.status || 'done',
      })
    );
    return { success: true, data: saved, message: '已保存' };
  }

  async listReviews(p: { page?: number; pageSize?: number }) {
    const page = p.page || 1;
    const pageSize = p.pageSize || 10;
    const [list, total] = await this.growthReviewModel.findAndCount({
      order: { id: 'DESC' },
      skip: (page - 1) * pageSize,
      take: pageSize,
    });
    return { list, total };
  }

  async deleteReview(id: number) {
    await this.growthReviewModel.delete(id);
    return { success: true };
  }

  /**
   * 「非会员每模块限看 quota 篇」影响评估（管理员只读，2026-11-03）。
   * 同时给两种口径：窗口内累计（≈终身额度）与按自然月（≈每月额度）。
   * 当前会员与内部账号从「会被拦」里剔除；只输出计数，不输出任何指纹/手机号。
   */
  async readingQuotaImpact(days = 90, quota = 5, exclude?: string[]) {
    const since = new Date(Date.now() - days * 86400000);
    const ex = new Set(this.excludedUserIds(exclude));
    const botExpr = `MAX(CASE WHEN v.userAgent REGEXP '${BOT_UA.source}' THEN 1 ELSE 0 END)`;
    const base = () =>
      this.viewLogModel
        .createQueryBuilder('v')
        .select('v.fingerprint', 'fingerprint')
        .addSelect('v.module', 'module')
        .addSelect('COUNT(DISTINCT v.articleKey)', 'articles')
        .addSelect(botExpr, 'bot')
        .where('v.createTime >= :since', { since })
        .groupBy('v.fingerprint')
        .addGroupBy('v.module');
    const toRows = (raw: any[]): ReadingRow[] =>
      raw.map((r) => ({
        fingerprint: String(r.fingerprint || ''),
        module: String(r.module || ''),
        articles: Number(r.articles || 0),
        bot: Number(r.bot) === 1,
      }));
    const whole = toRows(await base().getRawMany());
    const monthlyRaw = await base()
      .addSelect('LEFT(v.viewDate, 7)', 'month')
      .addGroupBy('LEFT(v.viewDate, 7)')
      .getRawMany();
    // 按月口径：每人取「最多的那个月」
    const peak = new Map<string, ReadingRow>();
    for (const r of toRows(monthlyRaw)) {
      const k = `${r.fingerprint}|${r.module}`;
      const prev = peak.get(k);
      if (!prev || r.articles > prev.articles) peak.set(k, { ...r, bot: r.bot || prev?.bot });
    }
    // 只给「登录且超额」的人查会员状态（量小）
    const candidates = Array.from(
      new Set(
        whole
          .filter((r) => !r.bot && readerKind(r.fingerprint) === 'login' && r.articles > quota)
          .map((r) => r.fingerprint)
      )
    ).slice(0, 2000);
    let members = 0;
    for (const uid of candidates) {
      if (ex.has(uid)) continue;
      try {
        if (await this.entitlementService.isMember(uid)) {
          ex.add(uid);
          members += 1;
        }
      } catch {
        /* 查不到按非会员算（偏保守：高估被拦人数） */
      }
    }
    const allReaders = new Set(whole.filter((r) => !r.bot).map((r) => r.fingerprint));
    return {
      days,
      quota,
      since: since.toISOString(),
      readers: allReaders.size,
      skippedMembersOrInternal: ex.size,
      membersOverQuota: members,
      cumulative: summarizeReading(whole, quota, ex),
      peakMonth: summarizeReading(Array.from(peak.values()), quota, ex),
    };
  }
}
