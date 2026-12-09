import { Inject, Provide } from '@midwayjs/core';
import { TypeORMDataSourceManager } from '@midwayjs/typeorm';
import { RedisService } from '@midwayjs/redis';
import { EntitlementService } from '../entitlement';
import { NoticeStore, PushInput } from './store';
import { MuteKey, NoticeCategory, TREEHOLE_KIND } from './render';

let sharedStore: NoticeStore | null = null;
/** 换了数据源（单测里每组一个临时库）就重建，免得拿着别的连接 */
let sharedQuery: unknown = null;

/**
 * 全站消息中心（顶栏铃铛）。各板块只管调 push()，合并、静音、保留期都在这里。
 * push 永不抛错：消息是附带效果，不能因为它让用户的主操作失败。
 */
@Provide()
export class NoticeService {
  @Inject()
  dataSourceManager: TypeORMDataSourceManager;

  @Inject()
  redisService: RedisService;

  @Inject()
  entitlementService: EntitlementService;

  get store(): NoticeStore {
    const ds = this.dataSourceManager.getDataSource('default');
    if (!sharedStore || sharedQuery !== ds.query) {
      sharedQuery = ds.query;
      sharedStore = new NoticeStore((sql, params) => ds.query(sql, params));
    }
    return sharedStore;
  }

  async push(p: PushInput): Promise<void> {
    try {
      await this.store.push(p);
    } catch (e) {
      console.warn('[notice] push failed', p.kind, (e as any)?.message);
    }
  }

  async retract(groupKeyPrefix: string): Promise<void> {
    try {
      await this.store.retract(groupKeyPrefix);
    } catch (e) {
      console.warn('[notice] retract failed', (e as any)?.message);
    }
  }

  /** 树洞原有的 notify 转进来：kind 映射、匿名、跳到纸条 */
  async pushTreehole(
    userId: string,
    kind: string,
    noteId: number,
    text: string,
    excerpt: string
  ): Promise<void> {
    const k = TREEHOLE_KIND[kind];
    if (!k) return;
    await this.push({
      userId,
      kind: k,
      groupKey: `th:${kind}:${noteId}`,
      text,
      excerpt,
      link: `/treehole/n/${noteId}`,
    });
  }

  async unread(userId: string) {
    await this.migrateTreehole(userId);
    // 待生效的会员补偿：用户回来时从今天起算（失败不影响铃铛）
    try {
      await this.entitlementService.activatePending?.(userId);
    } catch {
      /* ignore */
    }
    await this.ensureDerived(userId);
    return this.store.unread(userId);
  }

  list(
    userId: string,
    opts: { category?: NoticeCategory | 'all'; offset?: number; limit?: number }
  ) {
    return this.store.list(userId, opts);
  }

  markRead(
    userId: string,
    opts: { ids?: number[]; category?: NoticeCategory | 'all'; link?: string }
  ) {
    if (opts.link) return this.store.markReadByLink(userId, opts.link);
    return this.store.markRead(userId, opts);
  }

  /** 在「我的树洞」里看过了，铃铛里树洞那几条也算读过 */
  async markTreeholeRead(userId: string): Promise<void> {
    try {
      await this.store.markReadWhereKindPrefix(userId, 'th_');
    } catch {
      // 不影响树洞
    }
  }

  async settings(userId: string) {
    return { muted: await this.store.muted(userId) };
  }

  async saveSettings(userId: string, muted: MuteKey[]) {
    return { muted: await this.store.setMuted(userId, muted) };
  }

  /**
   * 消息中心上线前树洞自己存的未读通知（treehole_notice），每人第一次打开铃铛时搬一次。
   * 上线后树洞两边都写，所以按合并键去重，已经有的不再搬。
   */
  private async migrateTreehole(userId: string): Promise<void> {
    try {
      const fresh = await this.redisService
        .set(`notice:thmig:${userId}`, '1', 'EX', 30 * 86400, 'NX')
        .catch(() => null);
      if (!fresh) return;
      const ds = this.dataSourceManager.getDataSource('default');
      const rows = (await ds.query(
        `SELECT n.kind, n.note_id, n.cnt, n.text, n.updated_at, LEFT(t.content, 120) AS content
         FROM treehole_notice n LEFT JOIN treehole_note t ON t.id = n.note_id
         WHERE n.user_id = ? AND n.read_at IS NULL AND n.updated_at > DATE_SUB(NOW(), INTERVAL 30 DAY)`,
        [userId]
      )) as any[];
      for (const r of rows) {
        const k = TREEHOLE_KIND[r.kind];
        const groupKey = `th:${r.kind}:${r.note_id}`;
        if (!k || (await this.store.exists(userId, groupKey))) continue;
        await this.store.insertRaw({
          userId,
          kind: k,
          groupKey,
          cnt: Number(r.cnt) || 1,
          text: r.text || '',
          excerpt: r.content || '',
          link: `/treehole/n/${r.note_id}`,
          updatedAt: r.updated_at,
        });
      }
    } catch (e) {
      // 树洞表还没建、或查询失败：不影响铃铛
      console.warn('[notice] treehole migrate skipped', (e as any)?.message);
    }
  }

  /**
   * 不靠定时任务的「到点提醒」：用户来看铃铛时顺手补上（每人每天最多算一次）。
   * 目前只有会员到期：到期前 7 天、前 1 天各一条，同一个到期日每档只发一次。
   */
  private async ensureDerived(userId: string): Promise<void> {
    try {
      const key = `notice:derived:${userId}`;
      const fresh = await this.redisService
        .set(key, '1', 'EX', 6 * 3600, 'NX')
        .catch(() => 'OK');
      if (!fresh) return;
      const exp = await this.entitlementService.currentExpiry(userId);
      if (!exp) return;
      const days = Math.ceil((exp.getTime() - Date.now()) / 86400000);
      const tier = days <= 1 ? 1 : days <= 7 ? 7 : 0;
      if (!tier) return;
      const day = exp.toISOString().slice(0, 10);
      const groupKey = `member:exp${tier}:${day}`;
      if (await this.store.exists(userId, groupKey)) return;
      await this.push({
        userId,
        kind: 'member_expire',
        groupKey,
        text: tier === 1 ? '你的会员明天到期' : `你的会员还有 ${days} 天到期`,
        link: '/membership',
      });
    } catch (e) {
      console.warn('[notice] derived failed', (e as any)?.message);
    }
  }
}
