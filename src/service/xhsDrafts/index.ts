import { Inject, Provide } from '@midwayjs/core';
import { randomUUID } from 'crypto';
import { InterviewQuestionIndexService } from '../interview/questionIndex';
import { maskPhone } from '../annotation/admin';
import { XhsDraftAssets, prepareImage, imageBytes } from './assets';
import { XhsDraftStore } from './store';
import { editionOf } from './edition';
import {
  Action,
  copyOf,
  copyFingerprint,
  tasteOf,
  tasteReasonOf,
  topicCandidatesOf,
  DraftError,
  Failure,
  failureLabels,
  field,
  evidenceOf,
  MAX_SOURCES,
  orderedImages,
  publicRow,
  MAX_IMAGES,
  RecordRow,
  Scope,
  scopeOf,
  sha,
  Snapshot,
  Source,
  stale,
} from './model';

function blank(): Snapshot {
  return {
    folder: randomUUID(),
    manual: false,
    images: [],
    title: '',
    body: '',
    tags: [],
    sources: [],
    expected: 0,
  };
}

@Provide()
export class XhsDraftService {
  @Inject() store: XhsDraftStore;
  @Inject() assets: XhsDraftAssets;
  @Inject() questionIndex: InterviewQuestionIndexService;

  async sources(query: any): Promise<Source[]> {
    const term = field(query?.q, 100, '公司、题目或面经标识').toLowerCase();
    const { index } = await this.questionIndex.load();
    const matches: Source[] = [];
    const exact = index.find(a => a.articleKey.toLowerCase() === term);
    for (const { articleKey, title, questions } of exact ? [exact] : index) {
      for (const { question } of questions) {
        if (
          exact ||
          [title, articleKey, question].some(t =>
            t.toLowerCase().includes(term)
          )
        )
          matches.push({ articleKey, title, question });
        if (!exact && matches.length === 30) return matches;
      }
    }
    return matches;
  }

  private async verifySources(
    input: unknown,
    completeArticle?: unknown
  ): Promise<Source[]> {
    if (!Array.isArray(input) || input.length > MAX_SOURCES)
      throw new DraftError(
        '最多选择 50 道面经原题；超限请分篇，不可截断后标为完整'
      );
    if (!input.length && completeArticle == null) return [];
    const { index } = await this.questionIndex.load();
    const seen = new Set<string>();
    const verified = input.map(item => {
      const article = index.find(a => a.articleKey === item?.articleKey);
      const match = article?.questions.find(q => q.question === item?.question);
      if (!match || !article)
        throw new DraftError('当前面经目录中找不到该原题，请重新核对来源');
      const key = JSON.stringify([article.articleKey, match.question]);
      if (seen.has(key)) throw new DraftError('请去掉重复的原题');
      seen.add(key);
      return {
        articleKey: article.articleKey,
        title: article.title,
        question: match.question,
      };
    });
    if (completeArticle != null) {
      const article = index.find(a => a.articleKey === completeArticle);
      if (
        !article ||
        !article.questions.length ||
        article.questions.length !== verified.length ||
        verified.some(
          (q, i) =>
            q.articleKey !== completeArticle ||
            q.question !== article.questions[i].question
        )
      )
        throw new DraftError('完整题单必须逐题绑定该面经的全部原题并保持原序');
    }
    return verified;
  }

  private requireCoverage(
    copy: Snapshot | ReturnType<typeof copyOf>,
    scope: Scope
  ) {
    if (scope.channel !== 'interview' || !copy.completeArticle) return;
    const numbered = [
      ...copy.body.matchAll(/^\s*(\d{1,3})[.、)）．]\s*\S/gm),
    ].map(m => Number(m[1]));
    if (
      numbered.length !== copy.sources.length ||
      numbered.some((n, i) => n !== i + 1)
    )
      throw new DraftError(
        '编号题单需逐题对应原题，按 1 至 N 连续编号；请核对数量与原序'
      );
  }

  async list(query: any) {
    const { items, hasMore } = await this.store.list(query || {});
    return {
      hasMore,
      items: items.map(row => {
        const {
          day,
          channel,
          slot,
          revision,
          title,
          images,
          expected,
          failure,
          reviewed,
          at,
          status,
          sources,
        } = publicRow(row);
        return {
          day,
          channel,
          slot,
          revision,
          title,
          count: images.length,
          expected,
          failure,
          reviewed: !!reviewed,
          at,
          status,
          sourceCount:
            sources.length +
            Number(!!row.snapshot.evidence || !!row.snapshot.edition),
          edition: !!row.snapshot.edition,
          ready: publicRow(row).ready,
          tagCount: row.snapshot.tags.length,
        };
      }),
    };
  }

  private async detailOf(row: RecordRow) {
    const history = await this.store.history(row, row.revision);
    return {
      ...publicRow(row),
      history: history.map(h => ({
        ...h,
        actor: maskPhone(h.actor),
        failure: failureLabels[h.failure],
      })),
    };
  }

  async detail(input: any) {
    const row = await this.store.current(scopeOf(input));
    if (!row) throw new DraftError('该日期和栏目暂无草稿', 404);
    return this.detailOf(row);
  }

  async image(input: any) {
    const row = await this.store.current(scopeOf(input));
    const image = row?.snapshot.images.find(i => i.id === input.id);
    if (!image) throw new DraftError('图片未关联到该草稿', 404);
    if (String(row.revision) !== String(input.revision)) throw stale();
    const bytes = await this.assets.read(row.snapshot.folder, image);
    return { format: image.format, bytes };
  }

  private async append(
    scope: Scope,
    previous: RecordRow | undefined,
    actor: string,
    action: Action,
    snapshot: Snapshot,
    at = new Date().toISOString()
  ) {
    const row: RecordRow = {
      ...scope,
      revision: (previous?.revision || 0) + 1,
      actor,
      at,
      action,
      snapshot,
    };
    await this.store.append(row);
    return row;
  }

  private async failed(
    scope: Scope,
    old: RecordRow | undefined,
    actor: string,
    failure: Failure,
    expected?: number
  ) {
    const snapshot = old?.snapshot || blank();
    const count =
      !snapshot.title &&
      Number.isInteger(expected) &&
      expected >= 1 &&
      expected <= MAX_IMAGES
        ? expected
        : snapshot.expected;
    return this.append(scope, old, actor, 'failed', {
      ...snapshot,
      expected: count,
      failure,
      verifiedAt: undefined,
      reviewed: undefined,
    });
  }

  private async verifyAssets(scope: Scope, row: RecordRow, actor: string) {
    try {
      await this.assets.verify(row.snapshot.folder, row.snapshot.images);
    } catch (err) {
      if (row.snapshot.failure !== 'storage')
        await this.failed(scope, row, actor, 'storage');
      throw err;
    }
  }

  async command(input: any, actor: string) {
    const scope = scopeOf(input);
    const old = await this.store.current(scope);
    const current = old?.snapshot;
    const { action } = input;
    if (action === 'daily') {
      // Retry the same manifest after a lost response, even after subsequent manual edits.
      const sources = await this.verifySources(
        input.sources,
        input.completeArticle
      );
      evidenceOf(input.evidence, scope.channel, false);
      const copy = copyOf(input, sources);
      if (input.completeArticle != null)
        copy.completeArticle = input.completeArticle;
      if (input.edition != null)
        copy.edition = editionOf(input.edition, copy, scope);
      this.requireCoverage(copy, scope);
      const hashes: string[] = input.hashes;
      if (
        (!sources.length && !copy.edition) ||
        !copy.tags.length ||
        !Array.isArray(hashes) ||
        hashes.length !== copy.expected ||
        new Set(hashes).size !== hashes.length ||
        hashes.some(h => typeof h !== 'string' || !/^[a-f0-9]{64}$/.test(h))
      )
        throw new DraftError('日稿需要原题、标签和每张实际图片的有序摘要');
      const fingerprint = sha(JSON.stringify({ copy, hashes }));
      if (current?.plan?.fingerprint === fingerprint) return this.detailOf(old);
      // Previously persisted legacy editions may verify/replay unchanged, but a
      // new interview edition must not reintroduce the rejected public format.
      if (
        scope.channel === 'interview' &&
        copy.edition &&
        copy.edition.source.interview?.presentation?.style !== 'direct-v2'
      ) throw new DraftError('新面经需按现行直接场次和原序题单规范生成');
      if (
        current?.edition ||
        (copy.edition &&
          (current?.title || input.revision !== (old?.revision || 0)))
      )
        throw stale();
      // A broken, unaccepted file can be replaced. Pin the entire copy and accepted prefix.
      const repair =
        current?.plan &&
        current.failure &&
        input.revision === old.revision &&
        current.images.length < current.expected &&
        current.plan.fingerprint ===
          sha(JSON.stringify({ copy, hashes: current.plan.hashes })) &&
        current.images.every((image, i) => image.original === hashes[i]);
      if (
        current?.manual ||
        current?.publishedAt ||
        (current?.title && !repair)
      )
        throw stale();
      const snapshot = {
        ...(current || blank()),
        ...copy,
        plan: { hashes, fingerprint },
        failure: undefined,
      };
      try {
        return await this.detailOf(
          await this.append(scope, old, actor, action, snapshot)
        );
      } catch (err) {
        const latest = await this.store.current(scope);
        if (latest?.snapshot.plan?.fingerprint === fingerprint)
          return this.detailOf(latest);
        throw err;
      }
    }
    if (input.revision !== (old?.revision ?? 0)) throw stale();
    // Taste annotations are admin-only via the existing HTTP guard. They do not
    // reopen a published edition, approve it, verify assets, or change its copy.
    if (action === 'feedback') {
      if (!current?.title || !current.body)
        throw new DraftError('请先保存标题和正文', 404);
      const taste = tasteOf(input.taste);
      const reason = tasteReasonOf(taste, input.reason);
      const fingerprint = copyFingerprint(current);
      const previous = current.tasteFeedback;
      if (previous?.fingerprint === fingerprint && previous.taste === taste && previous.reason === reason)
        return this.detailOf(old);
      if (!taste && (!previous || previous.fingerprint !== fingerprint))
        return this.detailOf(old);
      const at = new Date().toISOString();
      return this.detailOf(await this.append(scope, old, actor, action, {
        ...current, tasteFeedback: { taste, fingerprint, at, actor, ...(reason ? { reason } : {}) },
        tasteEvent: { target: 'draft', fingerprint, taste, ...(reason ? { reason } : {}) },
      }, at));
    }
    if (action === 'setTopics' || action === 'topicFeedback') {
      if (scope.channel !== 'traffic' || scope.slot !== 1)
        throw new DraftError('候选选题仅归入流量帖第 1 篇');
      if (!current) throw new DraftError('请先选择已有流量稿批次', 404);
      const previous = current.topicCandidates || [];
      if (action === 'setTopics') {
        const topics = [...previous];
        for (const next of topicCandidatesOf(input.topics)) {
          const i = topics.findIndex(t => t.id === next.id);
          if (i < 0) topics.push(next);
          // Rated candidates retain their original source observation and audit.
          else if (!topics[i].tasteFeedback) topics[i] = next;
        }
        if (topics.length > 12) throw new DraftError('该批次最多保留 12 条候选选题');
        if (JSON.stringify(topics) === JSON.stringify(previous)) return this.detailOf(old);
        return this.detailOf(await this.append(scope, old, actor, action, {
          ...current, topicCandidates: topics,
        }));
      }
      const taste = tasteOf(input.taste);
      const reason = tasteReasonOf(taste, input.reason);
      const selected = previous.find(t => t.id === input.topicId);
      if (!selected) throw new DraftError('候选选题不存在，请重新载入', 404);
      if ((selected.tasteFeedback?.taste ?? null) === taste && selected.tasteFeedback?.reason === reason) return this.detailOf(old);
      const at = new Date().toISOString();
      const topics = previous.map(t => t.id === selected.id
        ? { ...t, tasteFeedback: { taste, fingerprint: t.id, at, actor, ...(reason ? { reason } : {}) } }
        : t);
      return this.detailOf(await this.append(scope, old, actor, action, {
        ...current, topicCandidates: topics,
        tasteEvent: { target: 'topic', fingerprint: selected.id, taste, topicId: selected.id, ...(reason ? { reason } : {}) },
      }, at));
    }
    if (action === 'failed') {
      if (
        current?.manual ||
        current?.reviewed ||
        (current?.title && current.images.length === current.expected)
      )
        throw stale();
      if (
        typeof input.failure !== 'string' ||
        !Object.prototype.hasOwnProperty.call(failureLabels, input.failure)
      )
        throw new DraftError('请使用已定义的失败原因');
      return this.detailOf(
        await this.failed(scope, old, actor, input.failure, input.expected)
      );
    }
    if (action === 'reopen') {
      if (!current?.publishedAt || input.confirm !== true)
        throw new DraftError('请确认撤销人工发布标记');
      return this.detailOf(
        await this.append(scope, old, actor, action, {
          ...current,
          manual: true,
          publishedAt: undefined,
          reviewed: undefined,
        })
      );
    }
    if (current?.publishedAt)
      throw new DraftError('已记录人工发布，当前版本已锁定', 409);
    if (action === 'verify') {
      if (
        !current?.plan ||
        current.manual ||
        current.images.length !== current.expected
      )
        throw stale();
      await this.verifyAssets(scope, old, actor);
      if (current.edition) {
        editionOf(current.edition, current, scope);
        if (current.verifiedAt && !current.failure) return this.detailOf(old);
        if (
          !Array.isArray(input.previewDigests) ||
          input.previewDigests.length !== current.expected ||
          current.images.some(
            (img, i) =>
              img.digest !== input.previewDigests[i] ||
              img.original !== current.plan.hashes[i]
          )
        )
          throw new DraftError('需要按顺序读回并验证全部私有图片', 409);
        return this.detailOf(
          await this.append(scope, old, actor, 'verified', {
            ...current,
            verifiedAt: new Date().toISOString(),
            failure: undefined,
            reviewed: undefined,
          })
        );
      }
      // A routine retry is read-only. Recovery never grants a human review.
      if (current.failure !== 'storage') return this.detailOf(old);
      return this.detailOf(
        await this.append(scope, old, actor, 'verified', {
          ...current,
          failure: undefined,
          reviewed: undefined,
        })
      );
    }
    if (action === 'save') {
      if (current?.edition || input.edition != null) throw stale();
      const copy = copyOf(
        input,
        await this.verifySources(input.sources, input.completeArticle)
      );
      const evidence = evidenceOf(input.evidence, scope.channel, true);
      if (input.completeArticle != null)
        copy.completeArticle = input.completeArticle;
      this.requireCoverage(copy, scope);
      const images = orderedImages(
        input.imageIds,
        current?.images || [],
        copy.expected
      );
      return this.detailOf(
        await this.append(scope, old, actor, action, {
          ...(current || blank()),
          ...copy,
          completeArticle: copy.completeArticle,
          evidence,
          images,
          manual: true,
          reviewed: undefined,
          failure: undefined,
        })
      );
    }

    if (!current || !['review', 'published'].includes(action))
      throw new DraftError('请先保存草稿');
    if (
      !current.title ||
      (current.edition && (!current.verifiedAt || current.failure)) ||
      (!current.edition &&
        !current.sources.length &&
        !(scope.channel === 'traffic' && current.evidence)) ||
      !current.tags.length ||
      !current.expected ||
      current.images.length !== current.expected ||
      (current.failure && current.failure !== 'storage')
    )
      throw new DraftError('请先核对来源、标签并补齐计划内的全部配图');
    if (input.confirm !== true) throw new DraftError('此操作需要人工确认');
    if (action === 'published' && !current.reviewed)
      throw new DraftError('请先核对当前版本', 409);
    // Check the bytes actually previewed in this order. Detail responses only contain opaque IDs.
    const seen = input.previewDigests;
    if (
      !Array.isArray(seen) ||
      seen.length !== current.expected ||
      current.images.some((image, i) => image.digest !== seen[i])
    )
      throw new DraftError('预览与当前版本不一致，请重新载入并逐张核对', 409);
    await this.verifySources(current.sources, current.completeArticle);
    if (current.edition) editionOf(current.edition, current, scope);
    evidenceOf(current.evidence, scope.channel, current.manual);
    this.requireCoverage(current, scope);
    await this.verifyAssets(scope, old, actor);
    const at = new Date().toISOString();
    if (action === 'review') {
      const note = input.note ? field(input.note, 300, '审核备注') : '';
      return this.detailOf(
        await this.append(
          scope,
          old,
          actor,
          action,
          {
            ...current,
            failure: undefined,
            reviewed: { at, actor, note },
          },
          at
        )
      );
    }
    // The timestamp denotes the operator's confirmation, not a platform receipt.
    return this.detailOf(
      await this.append(
        scope,
        old,
        actor,
        action,
        { ...current, publishedAt: at },
        at
      )
    );
  }

  async upload(input: any, actor: string) {
    const scope = scopeOf(input);
    const old = await this.store.current(scope);
    if (!old?.snapshot.title) throw new DraftError('请先保存文案与计划张数');
    const s = old.snapshot;
    const daily = input.mode === 'daily';
    if (!daily && input.mode !== 'manual')
      throw new DraftError('请选择上传方式');
    if (s.edition && !daily) throw stale();
    if (daily && (s.manual || !s.plan)) throw stale();
    if (s.edition && (s.reviewed || s.publishedAt)) throw stale();
    let raw: Buffer;
    try {
      raw = imageBytes(input.dataBase64);
    } catch (err) {
      if (
        old.revision === input.revision &&
        !s.publishedAt &&
        s.images.length < s.expected
      )
        await this.failed(scope, old, actor, 'image');
      throw err;
    }
    const original = sha(raw);
    const same = s.images.find(i => i.original === original);
    if (same && !s.failure) {
      await this.assets.read(s.folder, same);
      return this.detailOf(old);
    }
    if (s.publishedAt || input.revision !== old.revision) throw stale();
    // Recovery is restricted to an already committed blob in its frozen position.
    const restoring =
      s.edition && same && s.failure === 'storage' && input.repair === true;
    if (
      daily &&
      s.plan.hashes[restoring ? s.images.indexOf(same) : s.images.length] !==
        original
    )
      throw new DraftError('图片内容或顺序与日稿清单不一致，未覆盖', 409);
    if (input.repair && !restoring) throw stale();
    if (restoring) {
      try {
        await this.assets.read(s.folder, same);
        return this.detailOf(old);
      } catch (err) {
        if (!(err instanceof DraftError) || err.status !== 503) throw err;
      }
    }
    if (!same && s.images.length >= s.expected)
      throw new DraftError('已达到计划张数，请先调整计划或移除旧图');

    let result: Awaited<ReturnType<typeof prepareImage>>;
    try {
      result = await prepareImage(raw, s.folder);
    } catch (err) {
      if (!restoring)
        await this.failed(
          scope,
          old,
          actor,
          err.status === 400 ? 'image' : 'processing'
        );
      throw err;
    }
    const { image, bytes } = result;
    if (restoring && (image.id !== same.id || image.digest !== same.digest))
      throw stale();
    if (!same && s.images.some(i => i.id === image.id)) {
      if (daily) await this.failed(scope, old, actor, 'image');
      throw new DraftError('图片内容重复');
    }
    try {
      await this.assets.put(s.folder, image, bytes);
    } catch (err) {
      await this.failed(scope, old, actor, 'storage');
      throw err;
    }
    const snapshot = {
      ...s,
      images: same ? s.images : [...s.images, image],
      manual: s.manual || !daily,
      reviewed: undefined,
      verifiedAt: undefined,
      failure: restoring ? s.failure : undefined,
    };
    try {
      return await this.detailOf(
        await this.append(scope, old, actor, 'upload', snapshot)
      );
    } catch (err) {
      const latest = await this.store.current(scope);
      if (latest?.snapshot.images.some(i => i.id === image.id))
        return this.detailOf(latest);
      throw err;
    }
  }
}
