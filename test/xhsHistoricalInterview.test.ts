// @ts-nocheck -- the shared host CJS contract also runs unchanged on Node22 and Linux.
'use strict';
const fs = require('fs/promises'),
  p = require('path'),
  os = require('os'),
  crypto = require('crypto'),
  assert = require('node:assert/strict'),
  { snapshot, choose } = require('../scripts/xhs-sources.cjs');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const write = async (f, v) => {
  await fs.mkdir(p.dirname(f), { recursive: true });
  let b = JSON.stringify(v);
  await fs.writeFile(f, b, { mode: 0o600 });
  return sha(b);
};
const day = '2025-01-02',
  evidenceDay = '2024-12-28';
describe('XHS historical original source', () => {
  it('accepts only complete approved original source and rejects invalid chronology, spans and scope', async () => {
    const h = await fs.realpath(
      await fs.mkdtemp(p.join(os.tmpdir(), 'xhs-legacy-fixture-'))
    );
    try {
      const root = p.join(h, '.data-collector/reports/nowcoder-daily-content'),
        batch = '2024-11-28/session-0900/batch-001',
        id = '012345abcdef',
        key = 'fixture-ai-1',
        url = 'https://www.nowcoder.com/discuss/1234',
        source = p.join(root, batch, 'source', id, 'source.json'),
        date = '2024-11-01T00:00:00Z',
        collect = '2024-11-28T00:00:00Z',
        done = '2024-11-28T01:00:00Z',
        groups = ['1.甲问题🧪是什么？', '2.乙问题是什么？'],
        text = groups.join('') + '结束。',
        doc = {
          source: 'nowcoder',
          kind: 'post',
          canonicalUrl: url,
          title: '甲公司后端一面',
          text,
          html: groups.map((g) => `<p>${g}</p>`).join('') + '<p>结束。</p>',
          publishedAt: date,
          collectedAt: collect,
          sourceMetadata: {
            contentAccess: 'full',
            questionCount: 2,
            interviewRound: '一面',
          },
        };
      let raw = { document: doc },
        sourceHash = await write(source, raw),
        ip =
          batch +
          '/content-review/independent-content-review.final.actual.private.json',
        tp = batch + '/end-to-end-acceptance.actual.private.json',
        fp = p.join(root, batch, 'resource-content-review.final.private.json'),
        ev = {
          path: source,
          sha256: sourceHash,
          documentJson: true,
          sourceId: id,
          articleKey: key,
          canonicalUrl: url,
        },
        digest = sha('fixture'),
        review = {
          decision: 'approved',
          articleKeys: [key],
          blockingFindings: [],
          publicationDigest: digest,
          sourceEvidence: [ev],
        },
        ih = await write(p.join(root, ip), review),
        wrapper = {
          decision: 'approved',
          articleKeys: [key],
          publicationDigest: digest,
          independentReview: { path: p.join(root, ip), sha256: ih },
        },
        fh = await write(fp, wrapper),
        terminal = {
          status: 'end_to_end_verified',
          pr: 1,
          sourceCommit: 'a'.repeat(40),
          verifiedAt: done,
          interviewsPublished: 1,
          databaseVerified: 1,
          readerIndividualOk: 2,
          articleKeys: [key],
          sourceIds: [id],
          publicationDigest: digest,
          evidence: { finalReview: { path: fp, sha256: fh } },
        },
        th = await write(p.join(root, tp), terminal),
        offset = 0,
        spans = groups.map((g, n) => {
          const start = offset;
          offset += [...g].length;
          return {
            position: n + 1,
            sourceSpan: [start, offset],
            sourceSpanSha256: sha(g),
          };
        }),
        receipt = {
          type: 'verified-historical-interview',
          key,
          rawFile: source,
          sourceHash,
          spanProofs: spans,
          officialTerminal: {
            path: tp,
            sha256: th,
            status: terminal.status,
            pr: terminal.pr,
            commit: terminal.sourceCommit,
            verifiedAt: done,
          },
          independentReview: {
            path: ip,
            originalPath: ip,
            sha256: ih,
            canonicalMatch: true,
          },
        },
        receiptPath = p.join(
          h,
          'Documents/Codex',
          evidenceDay,
          'XHS-Week',
          day,
          'source-receipt.private.json'
        ),
        row = {
          day,
          evidenceDay,
          channel: 'interview',
          legacyType: 'verified-historical-interview-v1',
          legacyReceipt: receiptPath,
          source,
          sourceHash,
          articleKey: key,
          url,
          company: '甲公司',
          role: '后端',
          round: '一面',
          count: 2,
        };
      const rerun = async (r = receipt, over = {}) =>
        snapshot(
          { ...row, ...over, legacyHash: await write(receiptPath, r) },
          h,
          day
        );
      assert.equal((await rerun()).items.length, 2);
      let cases = 0;
      for (const proofs of [
        [spans[1], spans[0]],
        [
          { ...spans[0], sourceSpan: [0, spans[0].sourceSpan[1] - 1] },
          spans[1],
        ],
        [{ ...spans[0], sourceSpanSha256: sha('fake') }, spans[1]],
        [spans[0]],
      ]) {
        await assert.rejects(rerun({ ...receipt, spanProofs: proofs }));
        cases++;
      }
      await assert.rejects(
        rerun({
          ...receipt,
          independentReview: {
            ...receipt.independentReview,
            sha256: sha('wrong'),
          },
        })
      );
      cases++;
      await assert.rejects(
        rerun({
          ...receipt,
          officialTerminal: { ...receipt.officialTerminal, pr: 2 },
        })
      );
      cases++;
      await assert.rejects(rerun({ ...receipt, rawFile: receiptPath }));
      cases++;
      await assert.rejects(rerun(receipt, { round: '二面' }));
      cases++;
      const pinned = { ...row, legacyHash: await write(receiptPath, receipt) };
      let catalog = p.join(h, 'catalog');
      await write(p.join(catalog, 'sources.json'), {
        version: 1,
        rows: [pinned],
      });
      assert.equal(
        (await choose(catalog, 'interview', day, h)).items.length,
        2
      );
      await assert.rejects(choose(catalog, 'interview', '2025-01-03', h));
      cases++;
      console.log(
        JSON.stringify({
          synthetic: true,
          passes: 2,
          negative: cases,
          noProductionCalls: true,
          noImport: true,
        })
      );
    } finally {
      await fs.rm(h, { recursive: true, force: true });
    }
  });
});
