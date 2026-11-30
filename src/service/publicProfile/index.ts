import { Provide, Inject, Config } from '@midwayjs/core';
import { InjectEntityModel } from '@midwayjs/typeorm';
import { Repository, In, MoreThanOrEqual } from 'typeorm';
import { randomUUID } from 'crypto';
import { UserEntity } from '../../entity/user';
import { ArticleViewLogEntity } from '../../entity/articleViewLog';
import { ArticleEntity } from '../../entity/article';
import { ArticleReadingStateEntity } from '../../entity/articleReadingState';
import { QuizAttemptEntity } from '../../entity/quizAttempt';
import { MissionSubmissionEntity } from '../../entity/missionSubmission';
import { AlgorithmSubmissionEntity } from '../../entity/algorithm/submission';
import { AlgorithmProblemEntity } from '../../entity/algorithm/problem';
import { CohortService } from '../cohort';
import { BadgeService } from '../badge';
import { R } from '../../common/base.error.utils';
import { avatarSeedOf } from '../../common/avatar';
import { isRankingExcluded, publicNickName } from '../../common/leaderboard';
import { displayNickName } from '../../common/nickname';
import {
  PROFILE_MODULE_LABEL,
  bjDay,
  buildHeatmap,
  joinedMonth,
  mergeDayCounts,
  sanitizeProfileSlug,
  streakStats,
} from '../../common/publicProfile';

const HEATMAP_DAYS = 365;
const RECENT_LIMIT = 12;

/** 公开个人主页（类 GitHub profile）。隐私约定见 common/publicProfile.ts。 */
@Provide()
export class PublicProfileService {
  @Config('growthInternalUserIds')
  internalUserIds: string[];

  @InjectEntityModel(UserEntity)
  userModel: Repository<UserEntity>;

  @InjectEntityModel(ArticleViewLogEntity)
  viewLogModel: Repository<ArticleViewLogEntity>;

  @InjectEntityModel(ArticleEntity)
  articleModel: Repository<ArticleEntity>;

  @InjectEntityModel(ArticleReadingStateEntity)
  readingStateModel: Repository<ArticleReadingStateEntity>;

  @InjectEntityModel(QuizAttemptEntity)
  quizModel: Repository<QuizAttemptEntity>;

  @InjectEntityModel(MissionSubmissionEntity)
  missionSubmissionModel: Repository<MissionSubmissionEntity>;

  @InjectEntityModel(AlgorithmSubmissionEntity)
  submissionModel: Repository<AlgorithmSubmissionEntity>;

  @InjectEntityModel(AlgorithmProblemEntity)
  problemModel: Repository<AlgorithmProblemEntity>;

  @Inject()
  cohortService: CohortService;

  @Inject()
  badgeService: BadgeService;

  /** 这个账号的主页别人能不能看（测试号永远不能；用户关掉了也不能） */
  isProfileVisible(user: UserEntity | null | undefined): boolean {
    if (!user) return false;
    if (isRankingExcluded(user, this.internalUserIds || [])) return false;
    return user.profilePublic !== false;
  }

  /**
   * 给排行榜等处用：这些用户的主页 slug（手机号 → slug）。
   * 不公开 / 测试号不给 slug（前端就不做成链接）；老账号没有邀请码时补发一个。
   */
  async profileSlugs(users: UserEntity[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const u of users || []) {
      if (!u?.phoneNumber || !this.isProfileVisible(u)) continue;
      let code = String(u.inviteCode || '');
      if (!sanitizeProfileSlug(code)) {
        code = await this.ensureInviteCode(u);
        if (!code) continue;
      }
      out.set(u.phoneNumber, code);
    }
    return out;
  }

  /** 排行榜：这些人佩戴的主徽章（手机号 → 徽章），只给公开主页的人 */
  async primaryBadges(users: UserEntity[]) {
    const visible = (users || []).filter(
      u => u?.phoneNumber && this.isProfileVisible(u)
    );
    return this.badgeService
      .primaryBadges(visible.map(u => u.phoneNumber))
      .catch(() => new Map());
  }

  private async ensureInviteCode(u: UserEntity): Promise<string> {
    try {
      const fresh = randomUUID().replace(/-/g, '').slice(0, 8);
      await this.userModel
        .createQueryBuilder()
        .update(UserEntity)
        .set({ inviteCode: fresh })
        .where('phoneNumber = :p', { p: u.phoneNumber })
        .andWhere("(inviteCode IS NULL OR inviteCode = '')")
        .execute();
      const again = await this.userModel.findOne({
        where: { phoneNumber: u.phoneNumber },
      });
      return sanitizeProfileSlug(again?.inviteCode);
    } catch {
      return '';
    }
  }

  /** 本人：主页开关和自己的 slug */
  async mySettings(userId: string) {
    const user = await this.userModel.findOne({
      where: { phoneNumber: userId },
    });
    if (!user) throw R.error('用户不存在');
    const slug =
      sanitizeProfileSlug(user.inviteCode) ||
      (await this.ensureInviteCode(user));
    return { profilePublic: user.profilePublic !== false, slug };
  }

  async setVisibility(userId: string, visible: boolean) {
    const user = await this.userModel.findOne({
      where: { phoneNumber: userId },
    });
    if (!user) throw R.error('用户不存在');
    user.profilePublic = !!visible;
    await this.userModel.save(user);
    return this.mySettings(userId);
  }

  /**
   * 公开主页数据。viewerId 只认 token 解析出的本人（不信任入参），
   * 本人看自己时即使没公开也给全量（方便预览），并带上 isMe。
   * 不存在 / 测试号返回 null（接口照常 200，前端显示「没找到这个主页」，不弹全局报错）。
   */
  async getProfile(
    slugRaw: string,
    viewerId?: string | null,
    now = new Date()
  ) {
    const slug = sanitizeProfileSlug(slugRaw);
    if (!slug) return null;
    const user = await this.userModel.findOne({ where: { inviteCode: slug } });
    const isMe = !!user && !!viewerId && user.phoneNumber === viewerId;
    if (!user || (!isMe && isRankingExcluded(user, this.internalUserIds || [])))
      return null;

    const owner = {
      slug,
      nickName: isMe ? displayNickName(user) || '我' : publicNickName(user.nickName, user),
      avatar: user.avatar || '',
      avatarSeed: avatarSeedOf(user),
      joinedAt: joinedMonth(user.createTime),
      // 作品档案是另一道开关，没公开就不给入口
      portfolioSlug: user.portfolioPublic ? slug : null,
      headline: user.portfolioPublic ? user.portfolioHeadline || '' : '',
    };
    const visible = user.profilePublic !== false;
    if (!visible && !isMe) return { visible: false, isMe, owner };

    const uid = user.phoneNumber;
    // 会员（只认付过费且现在有效的，试用不算）、第一次来访、徽章 —— 2026-11-30 owner 要求主页透出
    const [member, firstVisit, achievements] = await Promise.all([
      this.badgeService
        .membership(uid)
        .catch(() => ({ since: null, active: false })),
      this.badgeService.firstVisit(user).catch(() => null),
      this.badgeService
        .publicEarned(uid)
        .catch(() => ({ worn: [], earned: [], total: 0 })),
    ]);
    const memberInfo =
      member.since && member.active
        ? {
            since: bjDay(member.since),
            days:
              Math.floor((now.getTime() - member.since.getTime()) / 86400000) +
              1,
          }
        : null;
    Object.assign(owner, {
      member: memberInfo,
      firstVisitAt: firstVisit ? bjDay(firstVisit) : null,
    });
    const since = new Date(now.getTime() - HEATMAP_DAYS * 86400 * 1000);
    const sinceDay = bjDay(since);

    const [
      readByModuleRows,
      viewDayRows,
      solvedRows,
      acceptedRecent,
      quizRows,
      quizzesTotal,
      mastered,
      projectsPassed,
      recentViews,
      badges,
    ] = await Promise.all([
      this.viewLogModel
        .createQueryBuilder('v')
        .select('v.module', 'module')
        .addSelect('COUNT(DISTINCT v.articleKey)', 'cnt')
        .where('v.fingerprint = :uid', { uid })
        .groupBy('v.module')
        .getRawMany<{ module: string; cnt: string }>(),
      this.viewLogModel
        .createQueryBuilder('v')
        .select('v.viewDate', 'day')
        .addSelect('COUNT(DISTINCT v.articleKey)', 'cnt')
        .where('v.fingerprint = :uid', { uid })
        .andWhere('v.viewDate >= :sinceDay', { sinceDay })
        .groupBy('v.viewDate')
        .getRawMany<{ day: string; cnt: string }>(),
      this.submissionModel
        .createQueryBuilder('s')
        .select('DISTINCT s.problemId', 'problemId')
        .where('s.userId = :uid', { uid })
        .andWhere('s.type = :t', { t: 'submit' })
        .andWhere('s.status = :st', { st: 'accepted' })
        .getRawMany<{ problemId: number }>(),
      this.submissionModel.find({
        select: ['problemId', 'createTime'],
        where: {
          userId: uid,
          type: 'submit',
          status: 'accepted',
          createTime: MoreThanOrEqual(since),
        },
        order: { createTime: 'DESC' },
        take: 2000,
      }),
      this.quizModel.find({
        select: ['createTime'],
        where: { userId: uid, createTime: MoreThanOrEqual(since) },
        take: 5000,
      }),
      this.quizModel.count({ where: { userId: uid } }),
      this.readingStateModel.count({
        where: { userId: uid, mastery: 'mastered' },
      }),
      this.missionSubmissionModel.count({
        where: { userId: uid, status: 'passed' },
      }),
      this.viewLogModel.find({
        select: ['articleKey', 'module', 'createTime'],
        where: { fingerprint: uid },
        order: { id: 'DESC' } as any,
        take: 60,
      }),
      this.cohortService.myBadges(uid).catch(() => []),
    ]);

    // ---- 统计 ----
    const readByModule = readByModuleRows
      .map(r => ({
        module: r.module,
        label: PROFILE_MODULE_LABEL[r.module] || '其他文章',
        count: Number(r.cnt) || 0,
      }))
      .filter(r => r.count > 0)
      .sort((a, b) => b.count - a.count);
    const articlesRead = readByModule.reduce((n, r) => n + r.count, 0);

    const solvedIds = solvedRows.map(r => Number(r.problemId)).filter(Boolean);
    const recentAcceptIds = acceptedRecent.map(s => Number(s.problemId));
    const problemIds = [...new Set([...solvedIds, ...recentAcceptIds])];
    const problems = problemIds.length
      ? await this.problemModel.find({
          select: ['id', 'title', 'slug', 'difficulty'],
          where: { id: In(problemIds as any) },
        })
      : [];
    const pMap = new Map(problems.map(p => [Number(p.id), p]));
    const algoByDifficulty = { easy: 0, medium: 0, hard: 0 } as Record<
      string,
      number
    >;
    for (const id of solvedIds) {
      const d = String(pMap.get(id)?.difficulty || '').toLowerCase();
      if (d in algoByDifficulty) algoByDifficulty[d]++;
    }

    // ---- 热力图：每天读过的文章 + 通过的题 + 做过的练一练 ----
    const viewDays: Record<string, number> = {};
    for (const r of viewDayRows) viewDays[String(r.day)] = Number(r.cnt) || 0;
    const algoDays: Record<string, number> = {};
    const seenAlgoDay = new Set<string>();
    for (const s of acceptedRecent) {
      const day = bjDay(s.createTime as any);
      const k = `${day}:${s.problemId}`;
      if (seenAlgoDay.has(k)) continue;
      seenAlgoDay.add(k);
      algoDays[day] = (algoDays[day] || 0) + 1;
    }
    const quizDays: Record<string, number> = {};
    for (const q of quizRows) {
      const day = bjDay(q.createTime as any);
      quizDays[day] = (quizDays[day] || 0) + 1;
    }
    const heatmap = buildHeatmap(
      mergeDayCounts(viewDays, algoDays, quizDays),
      HEATMAP_DAYS,
      now
    );
    const streak = streakStats(heatmap);

    // ---- 最近动态：读了哪篇、过了哪题（只给站内公开内容的标题） ----
    const seenKey = new Set<string>();
    const views = recentViews
      .filter(v => {
        const k = `${v.module}:${v.articleKey}`;
        if (seenKey.has(k)) return false;
        seenKey.add(k);
        return true;
      })
      .slice(0, RECENT_LIMIT);
    const arts = views.length
      ? await this.articleModel.find({
          select: ['articleKey', 'module', 'title'],
          where: { articleKey: In(views.map(v => v.articleKey)) },
        })
      : [];
    const titleOf = new Map(
      arts.map(a => [`${a.module}:${a.articleKey}`, a.title])
    );
    const titleAny = new Map(arts.map(a => [a.articleKey, a.title]));
    const recent: Array<{
      type: 'read' | 'solve';
      module: string;
      key: string;
      title: string;
      at: string;
      difficulty?: string;
    }> = [];
    for (const v of views) {
      const title =
        titleOf.get(`${v.module}:${v.articleKey}`) ||
        titleAny.get(v.articleKey);
      if (!title) continue; // 没有标题的（老数据 / 已下线）不展示裸 key
      recent.push({
        type: 'read',
        module: v.module,
        key: v.articleKey,
        title,
        at: new Date(v.createTime as any).toISOString(),
      });
    }
    const seenSolve = new Set<number>();
    for (const s of acceptedRecent) {
      const id = Number(s.problemId);
      if (seenSolve.has(id)) continue;
      seenSolve.add(id);
      const p = pMap.get(id);
      if (!p?.title) continue;
      recent.push({
        type: 'solve',
        module: 'algorithm',
        key: p.slug,
        title: p.title,
        difficulty: p.difficulty,
        at: new Date(s.createTime as any).toISOString(),
      });
      if (seenSolve.size >= RECENT_LIMIT) break;
    }
    recent.sort((a, b) => (a.at < b.at ? 1 : -1));

    return {
      visible,
      isMe,
      owner,
      stats: {
        articlesRead,
        readByModule,
        algoSolved: solvedIds.length,
        algoByDifficulty,
        quizzes: quizzesTotal,
        mastered,
        projectsPassed,
        ...streak,
      },
      heatmap,
      recent: recent.slice(0, RECENT_LIMIT),
      badges,
      achievements,
    };
  }
}
