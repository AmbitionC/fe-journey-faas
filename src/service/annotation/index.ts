import { Config, Inject, Provide } from '@midwayjs/core';
import { InjectEntityModel, TypeORMDataSourceManager } from '@midwayjs/typeorm';
import { In, Repository } from 'typeorm';
import { ArticleAnnotationEntity } from '../../entity/articleAnnotation';
import { UserEntity } from '../../entity/user';
import { R } from '../../common/base.error.utils';
import { publicNickName } from '../../common/leaderboard';
import { avatarSeedOf } from '../../common/avatar';
import { sendAlertMail } from '../../mcp/payNotify';
import { NoticeService } from '../notice';
import { PublicProfileService } from '../publicProfile';
import { crisisKeywordLevel, hasContact } from '../treehole/rules';
import {
  AnnotationSocialStore,
  FlagRow,
  LikeTarget,
  lineKey,
  ReplyRow,
} from './social';
import { AnnotationAdmin } from './admin';

export const SOCIAL_LIMITS = {
  /** 想法 + 回复，每人每天 */
  writesPerDay: 50,
  likesPerDay: 200,
  replyMax: 300,
  /** 被这么多人举报就先收起来，等人工看 */
  reportsToHold: 3,
  /** 「也划了这句」最多通知这么多位之前划过的人 */
  lineAlsoMax: 30,
};

let sharedStore: AnnotationSocialStore | null = null;
let sharedQuery: unknown = null;

interface Who {
  nickName: string;
  avatar: string;
  avatarSeed: string;
  slug: string;
}

/** 站内路径（前端传来的当前文章地址），挡掉外链；拼上锚点做消息跳转 */
export function noteLink(path: unknown, id: number): string {
  const p = String(path || '').split('#')[0];
  if (!p.startsWith('/') || p.startsWith('//') || p.length > 200) return '';
  if (!/^[\w\-./%~?=&]+$/.test(p)) return '';
  return `${p}#note-${id}`;
}

/** 北京时间的日期，line_also 按天合并 */
function bjDay(now = new Date()): string {
  return new Date(now.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

@Provide()
export class AnnotationService {
  @InjectEntityModel(ArticleAnnotationEntity)
  annotationModel: Repository<ArticleAnnotationEntity>;

  @InjectEntityModel(UserEntity)
  userModel: Repository<UserEntity>;

  @Inject()
  dataSourceManager: TypeORMDataSourceManager;

  @Inject()
  noticeService: NoticeService;

  @Inject()
  publicProfileService: PublicProfileService;

  /** 内部 / 自测账号（和增长看板同一份名单），统计时排除 */
  @Config('growthInternalUserIds')
  internalUserIds: string[];

  /** 测试替身入口 */
  socialStore: AnnotationSocialStore | null = null;
  alert: (subject: string, text: string) => Promise<unknown> = (s, t) =>
    sendAlertMail(process.env, s, t);

  get social(): AnnotationSocialStore {
    if (this.socialStore) return this.socialStore;
    const ds = this.dataSourceManager.getDataSource('default');
    if (!sharedStore || sharedQuery !== ds.query) {
      sharedQuery = ds.query;
      sharedStore = new AnnotationSocialStore((sql, params) =>
        ds.query(sql, params)
      );
    }
    return sharedStore;
  }

  private async nickOf(userId: string): Promise<string> {
    try {
      const user = await this.userModel.findOneBy({ phoneNumber: userId });
      return user?.nickName || '';
    } catch {
      return '';
    }
  }

  /** 手机号 → 对外身份（昵称打码、头像、公开主页 slug）。查不到就只给存档昵称。 */
  private async people(
    ids: string[],
    fallback: Map<string, string> = new Map()
  ): Promise<Map<string, Who>> {
    const out = new Map<string, Who>();
    const uniq = Array.from(new Set(ids.filter(Boolean)));
    let users: UserEntity[] = [];
    let slugs = new Map<string, string>();
    if (uniq.length) {
      try {
        users = await this.userModel.find({
          where: { phoneNumber: In(uniq) },
        });
      } catch {
        users = [];
      }
      try {
        if (this.publicProfileService)
          slugs = await this.publicProfileService.profileSlugs(users);
      } catch {
        slugs = new Map();
      }
    }
    const byPhone = new Map(users.map(u => [u.phoneNumber, u]));
    for (const id of uniq) {
      const u = byPhone.get(id);
      out.set(id, {
        nickName: publicNickName(u?.nickName || fallback.get(id) || '', u),
        avatar: u?.avatar || '',
        avatarSeed: avatarSeedOf(u),
        slug: slugs.get(id) || '',
      });
    }
    return out;
  }

  /** 不是本人的：仅自己可见、在审、已移除的都不给看 */
  private visible(
    item: { id?: any; userId: string },
    flag: FlagRow | undefined,
    viewerId: string
  ): boolean {
    if (viewerId && item.userId === viewerId) return flag?.status !== 'removed';
    if (!flag) return true;
    return !flag.private && flag.status === 'approved';
  }

  private async findIdea(id: number) {
    const a = await this.annotationModel.findOneBy({ id: id as any });
    if (!a) throw R.error('这条想法已经不在了');
    return a;
  }

  private async guardText(
    userId: string,
    text: string
  ): Promise<'approved' | 'held'> {
    if (hasContact(text)) throw R.error('想法和回复里不能留联系方式或外链');
    const n = await this.social.writesToday(userId);
    if (n >= SOCIAL_LIMITS.writesPerDay)
      throw R.error('今天写得够多了，明天再来吧');
    return crisisKeywordLevel(text) >= 2 ? 'held' : 'approved';
  }

  private async alertHeld(what: string, text: string) {
    try {
      await this.alert(
        `知识库${what}命中危机关键词，已先收起`,
        `${what}内容：\n${text.slice(
          0,
          500
        )}\n\n已设为仅作者本人可见，请在管理后台处理。`
      );
    } catch {
      // 告警失败不影响用户
    }
  }

  async createAnnotation(
    userId: string,
    data: {
      articleKey: string;
      module: string;
      type: string;
      selectedText: string;
      prefixText: string;
      suffixText: string;
      noteContent?: string;
      private?: boolean;
      path?: string;
    }
  ) {
    const isNote = data.type === 'note';
    const content = isNote ? String(data.noteContent || '').trim() : '';
    let status: 'approved' | 'held' = 'approved';
    if (isNote && content) status = await this.guardText(userId, content);

    const nickName = await this.nickOf(userId);
    const annotation = await this.annotationModel.save({
      userId,
      nickName,
      articleKey: data.articleKey,
      module: data.module,
      type: data.type,
      selectedText: data.selectedText,
      prefixText: data.prefixText || '',
      suffixText: data.suffixText || '',
      noteContent: isNote ? content : null,
    });
    const id = Number(annotation.id);
    const priv = !!data.private;
    try {
      if (priv || status !== 'approved')
        await this.social.setFlag(id, { private: priv, status });
    } catch (e) {
      console.warn('[annotation] setFlag failed', (e as any)?.message);
    }
    if (status === 'held') await this.alertHeld('想法', content);
    if (!priv && status === 'approved')
      await this.notifyLineAlso(userId, nickName, annotation, data.path);
    return { ...annotation, private: priv, held: status === 'held' };
  }

  /** 之前划过同一句的人：「XX 也划了你划过的这句」，按天合并，最多通知 30 位 */
  private async notifyLineAlso(
    userId: string,
    nickName: string,
    a: ArticleAnnotationEntity,
    path?: string
  ) {
    try {
      const key = lineKey(a.selectedText);
      const all = await this.annotationModel.find({
        where: { articleKey: a.articleKey, module: a.module },
        order: { createTime: 'ASC' },
      });
      const same = all.filter(
        x => String(x.id) !== String(a.id) && lineKey(x.selectedText) === key
      );
      // 自己之前划过这句就不再通知（反复划、删了再划都不刷屏）
      if (same.some(x => x.userId === userId)) return;
      const flags = await this.social.flags(same.map(x => Number(x.id)));
      const firstOf = new Map<string, ArticleAnnotationEntity>();
      for (const x of same) {
        const f = flags.get(Number(x.id));
        if (f?.private || (f && f.status !== 'approved')) continue;
        if (!firstOf.has(x.userId)) firstOf.set(x.userId, x);
      }
      const recipients = Array.from(firstOf.values()).slice(
        -SOCIAL_LIMITS.lineAlsoMax
      );
      if (!recipients.length) return;
      const me = (
        await this.people([userId], new Map([[userId, nickName]]))
      ).get(userId);
      const day = bjDay();
      for (const r of recipients)
        await this.noticeService?.push({
          userId: r.userId,
          kind: 'line_also',
          groupKey: `line:${a.module}:${a.articleKey}:${key}:${day}`,
          actorName: me?.nickName || '',
          actorSlug: me?.slug || '',
          excerpt: String(a.selectedText || '').slice(0, 120),
          link: noteLink(path, Number(r.id)),
        });
    } catch (e) {
      console.warn('[annotation] line_also failed', (e as any)?.message);
    }
  }

  /**
   * 公开接口：userId 是手机号，绝不回给别人。只对本人的条目回填（老前端靠它判断「能删」），
   * 其余一律空串；新前端看 mine。别人的「仅自己可见」和在审内容不下发。
   */
  async getAnnotations(articleKey: string, module: string, viewerId = '') {
    const list = await this.annotationModel.find({
      where: { articleKey, module },
      order: { createTime: 'ASC' },
    });
    const ids = list.map(i => Number(i.id));
    let flags = new Map<number, FlagRow>();
    let likes = new Map<number, { count: number; liked: boolean }>();
    let replies = new Map<number, number>();
    try {
      flags = await this.social.flags(ids);
    } catch {
      flags = new Map();
    }
    const shown = list.filter(i =>
      this.visible(i, flags.get(Number(i.id)), viewerId)
    );
    const noteIds = shown.filter(i => i.type === 'note').map(i => Number(i.id));
    try {
      likes = await this.social.likeStats('note', noteIds, viewerId);
      replies = await this.social.replyCounts(noteIds);
    } catch {
      // 社交表不可用时照常返回划线
    }
    const people = await this.people(
      shown.map(i => i.userId),
      new Map(shown.map(i => [i.userId, i.nickName]))
    );
    // 同一句有几个人划（公开的，去重到人）
    const lineUsers = new Map<string, Set<string>>();
    const keys = new Map<number, string>();
    for (const i of shown) {
      const k = lineKey(i.selectedText);
      keys.set(Number(i.id), k);
      if (!lineUsers.has(k)) lineUsers.set(k, new Set());
      lineUsers.get(k)!.add(i.userId);
    }
    return shown.map(item => {
      const id = Number(item.id);
      const mine = !!viewerId && item.userId === viewerId;
      const who = people.get(item.userId);
      const flag = flags.get(id);
      const k = keys.get(id) || '';
      return {
        id: item.id,
        userId: mine ? viewerId : '',
        mine,
        nickName: who?.nickName || publicNickName(item.nickName),
        avatar: who?.avatar || '',
        avatarSeed: who?.avatarSeed || 'journey',
        slug: who?.slug || '',
        type: item.type,
        selectedText: item.selectedText,
        prefixText: item.prefixText,
        suffixText: item.suffixText,
        noteContent: item.noteContent,
        createTime: item.createTime,
        private: !!flag?.private,
        held: mine && flag?.status === 'held',
        likeCount: likes.get(id)?.count || 0,
        liked: !!likes.get(id)?.liked,
        replyCount: replies.get(id) || 0,
        lineKey: k,
        lineCount: lineUsers.get(k)?.size || 1,
      };
    });
  }

  async deleteAnnotation(id: number, userId: string) {
    const annotation = await this.annotationModel.findOneBy({ id: id as any });
    if (!annotation) {
      throw R.error('标注不存在');
    }
    if (annotation.userId !== userId) {
      throw R.forbiddenError('只能删除自己的标注');
    }
    await this.annotationModel.remove(annotation);
    try {
      await this.social.purgeAnnotation(Number(id));
    } catch (e) {
      console.warn('[annotation] purge failed', (e as any)?.message);
    }
    await this.noticeService?.retract(`idea:${id}:`);
    return { success: true };
  }

  /** 改「仅自己可见」 */
  async setPrivate(id: number, userId: string, priv: boolean) {
    const a = await this.findIdea(id);
    if (a.userId !== userId) throw R.forbiddenError('只能改自己的想法');
    const flag = (await this.social.flags([id])).get(id);
    await this.social.setFlag(id, {
      private: priv,
      status: flag?.status || 'approved',
    });
    return { private: priv };
  }

  // ---------- 赞 ----------

  async toggleLike(
    userId: string,
    type: LikeTarget,
    id: number,
    path?: string
  ): Promise<{ liked: boolean; count: number }> {
    let ownerId = '';
    let ideaId = id;
    let excerpt = '';
    if (type === 'note') {
      const a = await this.findIdea(id);
      if (a.type !== 'note') throw R.error('只能给想法点赞');
      const flag = (await this.social.flags([id])).get(id);
      if (!this.visible(a, flag, userId)) throw R.error('这条想法已经不在了');
      ownerId = a.userId;
      excerpt = String(a.noteContent || '');
    } else {
      const r = await this.social.reply(id);
      if (!r || r.status !== 'approved') throw R.error('这条回复已经不在了');
      ownerId = r.user_id;
      ideaId = r.annotation_id;
      excerpt = r.content;
    }
    if ((await this.social.likesToday(userId)) >= SOCIAL_LIMITS.likesPerDay)
      throw R.error('今天点的赞已经够多了，明天再来吧');
    const res = await this.social.toggleLike(type, id, userId);
    if (res.liked && res.first && ownerId !== userId) {
      const me = (await this.people([userId])).get(userId);
      await this.noticeService?.push({
        userId: ownerId,
        kind: type === 'note' ? 'idea_like' : 'reply_like',
        groupKey:
          type === 'note' ? `idea:${ideaId}:like` : `idea:${ideaId}:rl:${id}`,
        actorName: me?.nickName || '',
        actorSlug: me?.slug || '',
        excerpt: excerpt.slice(0, 120),
        link: noteLink(path, ideaId),
      });
    }
    return { liked: res.liked, count: res.count };
  }

  // ---------- 回复（只有一层：都挂在想法下面，回复某条回复时记下回的是谁） ----------

  private async replyViews(rows: ReplyRow[], viewerId: string) {
    const ids = rows.map(r => r.id);
    let likes = new Map<number, { count: number; liked: boolean }>();
    try {
      likes = await this.social.likeStats('reply', ids, viewerId);
    } catch {
      likes = new Map();
    }
    const people = await this.people(
      rows.flatMap(r => [r.user_id, r.reply_to_user || ''])
    );
    return rows.map(r => {
      const who = people.get(r.user_id);
      return {
        id: r.id,
        annotationId: r.annotation_id,
        mine: !!viewerId && r.user_id === viewerId,
        nickName: who?.nickName || '匿名用户',
        avatar: who?.avatar || '',
        avatarSeed: who?.avatarSeed || 'journey',
        slug: who?.slug || '',
        content: r.content,
        replyToId: r.reply_to_id,
        replyToName: r.reply_to_user
          ? people.get(r.reply_to_user)?.nickName || ''
          : '',
        held: r.status === 'held',
        likeCount: likes.get(r.id)?.count || 0,
        liked: !!likes.get(r.id)?.liked,
        time: r.ts,
      };
    });
  }

  async listReplies(annotationId: number, viewerId = '') {
    const a = await this.findIdea(annotationId);
    const flag = (await this.social.flags([annotationId])).get(annotationId);
    if (!this.visible(a, flag, viewerId)) throw R.error('这条想法已经不在了');
    return this.replyViews(
      await this.social.replies(annotationId, viewerId),
      viewerId
    );
  }

  async addReply(
    userId: string,
    body: {
      annotationId: number;
      content: string;
      replyToId?: number | null;
      path?: string;
    }
  ) {
    const content = String(body.content || '').trim();
    if (!content) throw R.error('写点什么再发吧');
    if (content.length > SOCIAL_LIMITS.replyMax)
      throw R.error(`回复最多 ${SOCIAL_LIMITS.replyMax} 字`);
    const a = await this.findIdea(body.annotationId);
    if (a.type !== 'note') throw R.error('只能回复想法');
    const flag = (await this.social.flags([Number(a.id)])).get(Number(a.id));
    if (!this.visible(a, flag, userId) || (flag && flag.status !== 'approved'))
      throw R.error('这条想法已经不在了');
    if (flag?.private) throw R.error('这条想法仅作者自己可见');

    let replyTo: ReplyRow | null = null;
    if (body.replyToId) {
      replyTo = await this.social.reply(Number(body.replyToId));
      if (
        !replyTo ||
        replyTo.annotation_id !== Number(a.id) ||
        replyTo.status !== 'approved'
      )
        throw R.error('你要回复的那条已经不在了');
    }
    const status = await this.guardText(userId, content);
    const rid = await this.social.addReply({
      annotationId: Number(a.id),
      userId,
      content,
      replyToId: replyTo?.id ?? null,
      replyToUser: replyTo?.user_id ?? null,
      status,
    });
    if (status === 'held') await this.alertHeld('回复', content);
    else {
      const me = (await this.people([userId])).get(userId);
      const link = noteLink(body.path, Number(a.id));
      const base = {
        actorName: me?.nickName || '',
        actorSlug: me?.slug || '',
        excerpt: content.slice(0, 120),
        link,
      };
      if (a.userId !== userId)
        await this.noticeService?.push({
          ...base,
          userId: a.userId,
          kind: 'idea_reply',
          groupKey: `idea:${a.id}:r:${rid}`,
        });
      if (replyTo && replyTo.user_id !== userId && replyTo.user_id !== a.userId)
        await this.noticeService?.push({
          ...base,
          userId: replyTo.user_id,
          kind: 'reply_reply',
          groupKey: `idea:${a.id}:rr:${rid}`,
        });
    }
    const row = await this.social.reply(rid);
    return (await this.replyViews(row ? [row] : [], userId))[0];
  }

  /** 回复的作者、或者这条想法的作者，都可以删 */
  async deleteReply(id: number, userId: string) {
    const r = await this.social.reply(id);
    if (!r || r.status === 'removed') return { success: true };
    if (r.user_id !== userId) {
      const a = await this.annotationModel.findOneBy({
        id: r.annotation_id as any,
      });
      if (!a || a.userId !== userId)
        throw R.forbiddenError('只能删除自己的回复');
    }
    await this.social.removeReply(id);
    const p = `idea:${r.annotation_id}:`;
    await this.noticeService?.retract(`${p}r:${id}`);
    await this.noticeService?.retract(`${p}rr:${id}`);
    await this.noticeService?.retract(`${p}rl:${id}`);
    return { success: true };
  }

  // ---------- 举报 ----------

  async report(userId: string, type: LikeTarget, id: number, reason: string) {
    let text = '';
    if (type === 'note') {
      const a = await this.findIdea(id);
      if (a.userId === userId) throw R.error('不能举报自己');
      text = String(a.noteContent || a.selectedText || '');
    } else {
      const r = await this.social.reply(id);
      if (!r) throw R.error('这条回复已经不在了');
      if (r.user_id === userId) throw R.error('不能举报自己');
      text = r.content;
    }
    const n = await this.social.report(type, id, userId, String(reason || ''));
    if (n >= SOCIAL_LIMITS.reportsToHold) {
      if (type === 'note') {
        const flag = (await this.social.flags([id])).get(id);
        if (flag?.status !== 'removed')
          await this.social.setFlag(id, {
            private: !!flag?.private,
            status: 'held',
          });
      } else await this.social.setReplyStatus(id, 'held');
    }
    if (n === 1 || n === SOCIAL_LIMITS.reportsToHold) {
      try {
        await this.alert(
          `知识库${type === 'note' ? '想法' : '回复'}被举报（${n} 人）`,
          `理由：${
            String(reason || '').slice(0, 200) || '（未填）'
          }\n内容：\n${text.slice(0, 500)}\n\n${
            n >= SOCIAL_LIMITS.reportsToHold ? '已自动收起，' : ''
          }请在管理后台处理。`
        );
      } catch {
        // ignore
      }
    }
    return { success: true };
  }

  // ---------- 管理后台（front-end-journey-manager「划线互动」页） ----------

  private async admin(): Promise<AnnotationAdmin> {
    const store = this.social;
    await store.ensureSchema();
    return new AnnotationAdmin(store.q);
  }

  async adminQueue() {
    return (await this.admin()).queue();
  }

  async adminReview(body: { type?: string; id?: number; action?: string }) {
    const type = body.type === 'reply' ? 'reply' : 'note';
    const action = body.action === 'restore' ? 'restore' : 'remove';
    const id = Number(body.id);
    if (!id) throw R.error('缺少 id');
    const res = await (await this.admin()).review(type, id, action);
    if (action === 'remove') {
      if (type === 'note') await this.noticeService?.retract(`idea:${id}:`);
      else {
        const r = await this.social.reply(id);
        if (r)
          for (const k of ['r', 'rr', 'rl'])
            await this.noticeService?.retract(
              `idea:${r.annotation_id}:${k}:${id}`
            );
      }
    }
    return res;
  }

  async adminStats(days: unknown) {
    return (await this.admin()).stats(
      Number(days) || 7,
      this.internalUserIds || []
    );
  }
}
