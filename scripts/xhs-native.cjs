'use strict';
// Codex is the host. The CLI never launches an image provider or draws a substitute.
const path = require('node:path');
const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { sha, stamp, check, regular, atomic, locked, readState } = require('./xhs-private.cjs');
const { validPrompt } = require('./xhs-sources.cjs');

const nativeName = /^exec-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.(png|jpe?g)$/i;

async function flatInventory(root) {
  if (!root) return undefined;
  try {
    check((await fs.realpath(root)) === root, 'native_path');
    const st = await fs.lstat(root);
    check(st.isDirectory() && st.uid === process.getuid(), 'native_path');
    const names = (await fs.readdir(root)).filter(name => nativeName.test(name));
    check(names.length <= 4096, 'native_path');
    return names.map(sha).sort();
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

function flatReceiptHash(a) {
  return sha(JSON.stringify([a.id, a.threadHash, a.plan, a.page, a.output, a.digest, a.flatHintHash, a.flatBeforeHash]));
}

function inspect(bytes) {
  check(bytes.length <= 4 * 1024 * 1024, 'oversize');
  const { cleanImage } = require('../dist/service/xhsDrafts/codec');
  let image;
  try {
    image = cleanImage(bytes, 'local-verification').image;
  } catch {
    check(false, 'invalid_image');
  }
  check(image.width >= 720 && image.height > image.width, 'dimensions');
  return {
    sha256: sha(bytes),
    readback: image.digest,
    width: image.width,
    height: image.height,
    format: image.format,
  };
}

// Bind a checked page to this copy, source, slot, page order, prompt and exact bytes.
function planDigest(state) {
  const { scope, source, title, body, tags, pages } = state;
  return sha(
    JSON.stringify({
      scope,
      source,
      title,
      body,
      tags,
      prompts: pages.map(p => p.attempts[0]?.prompt || p.prompt),
    })
  );
}
function checkPage(state, page, i) {
  const a = page.attempts.at(-1);
  check(
    a &&
      !a.pending &&
      !a.failure &&
      !a.rejected &&
      a.tool === 'image_gen' &&
      a.promptHash === sha(page.prompt) &&
      a.digest === page.asset?.sha256 &&
      a.promptVersion === page.attempts.length &&
      page.attempts.length <= 2 &&
      Date.parse(a.requestedAt) <= Date.parse(a.returnedAt) &&
      Date.parse(a.returnedAt) <= Date.parse(page.accepted) &&
      page.asset.file === i + 1 + '-v' + a.promptVersion + '.' + page.asset.format,
    'receipt'
  );
  if (a.flatHintHash) check(a.flatReceipt === flatReceiptHash(a), 'receipt');
  if (state.version === 2)
    check(
      a.page === i + 1 &&
        /^exec-[a-f0-9-]{36}\.(png|jpe?g)$/i.test(a.output) &&
        a.plan === state.frozen &&
        a.review ===
          sha(JSON.stringify([a.id, a.promptHash, a.plan, a.page, a.digest, page.accepted])),
      'receipt'
    );
}
async function cached(dir, page) {
  const bytes = await regular(path.join(dir, page.asset.file), dir, 4 * 1024 * 1024);
  check(sha(bytes) === page.asset.sha256, 'cache_changed');
  return bytes;
}

async function imageStep({
  state,
  dir,
  generated,
  flatGenerated,
  action,
  input,
  save,
  log,
  result,
  index,
  thread,
}) {
  const page = state.pages[index];
  const n = index + 1;
  let a = page.attempts.at(-1);
  if (action === 'render' || action === 'retry') {
    const retry =
      action === 'retry' &&
      a?.failure === 'image_unavailable' &&
      input.attempt === a.id &&
      input.confirmedNoImage === true &&
      input.toolAvailable === true;
    check(
      !page.asset &&
        !a?.pending &&
        page.attempts.length < 2 &&
        (retry || (action === 'render' && (!a || a.rejected))),
      'do_not_regenerate'
    );
    a = {
      id: randomUUID(),
      page: n,
      plan: state.frozen,
      promptVersion: page.attempts.length + 1,
      promptHash: sha(page.prompt),
      requestedAt: stamp(),
      tool: 'image_gen',
      model: null,
      threadHash: sha(thread),
      pending: true,
      flatBefore: await flatInventory(flatGenerated),
    };
    page.attempts.push(a);
    await save();
    await log('native_requested', {
      page: n,
      attempt: a.id,
      version: a.promptVersion,
      promptHash: a.promptHash,
    });
    return result('native', { page: n, attempt: a.id, prompt: page.prompt });
  }
  if (action === 'unavailable' || action === 'capture') {
    check(
      a?.pending && a.id === input.attempt && !page.asset && a.promptHash === sha(page.prompt),
      'ticket'
    );
    if (action === 'unavailable') {
      a.pending = false;
      a.failure = 'image_unavailable';
      if (Array.isArray(a.flatBefore)) {
        a.flatBeforeHash = sha(JSON.stringify(a.flatBefore));
        delete a.flatBefore;
      }
      await save();
      check(false, 'image_unavailable');
    }
    check(typeof input.file === 'string' && path.resolve(input.file) === input.file, 'native_path');
    const name = path.basename(input.file);
    const owner = path.dirname(input.file);
    const flat = !!flatGenerated && owner === flatGenerated;
    const nested = path.dirname(owner) === generated && sha(path.basename(owner)) === a.threadHash;
    check(nativeName.test(name) && (flat || nested), 'native_path');
    if (flat) {
      // The flat host has no per-thread directory. Require the exact trusted tool
      // callback, its own attempt/thread, a snapshot taken before requesting, and
      // fresh file identity. A path guessed from a directory listing is not a receipt.
      check(
        sha(thread) === a.threadHash &&
          Array.isArray(a.flatBefore) &&
          !a.flatBefore.includes(sha(name)) &&
          (await fs.realpath(flatGenerated)) === flatGenerated,
        'native_path'
      );
      check(
        input.outputHint === `Generated images are saved to ${flatGenerated} as ${input.file} by default.` &&
          typeof input.sha256 === 'string' &&
          /^[a-f0-9]{64}$/.test(input.sha256),
        'native_receipt'
      );
    }
    const bytes = await regular(input.file, owner, 4 * 1024 * 1024, Date.parse(a.requestedAt), flat);
    const info = inspect(bytes);
    if (flat) check(info.sha256 === input.sha256, 'native_receipt');
    check(
      !state.pages.some(
        p => p.asset?.sha256 === info.sha256 || p.asset?.readback === info.readback
      ),
      'duplicate_image'
    );
    const file = n + '-v' + a.promptVersion + '.' + info.format;
    const dayDir = path.dirname(dir);
    await locked(dayDir, async () => {
      const peer = state.scope.channel === 'interview' ? 'traffic' : 'interview';
      const other = await readState(path.join(dayDir, peer, 'manifest.json'));
      check(
        !other?.pages.some(
          p => p.asset?.sha256 === info.sha256 || p.asset?.readback === info.readback
        ),
        'duplicate_image'
      );
      await atomic(path.join(dir, file), bytes);
      page.asset = { ...info, file };
      Object.assign(a, { pending: false, output: name, returnedAt: stamp(), digest: info.sha256 });
      if (Array.isArray(a.flatBefore)) {
        a.flatBeforeHash = sha(JSON.stringify(a.flatBefore));
        delete a.flatBefore;
      }
      if (flat) {
        a.flatHintHash = sha(input.outputHint);
        a.flatReceipt = flatReceiptHash(a);
      }
      await save();
    });
    await log('native_returned', { page: n, attempt: a.id, ...info });
  }
  if (page.asset) {
    await cached(dir, page);
    if (action === 'accept' || action === 'revise') {
      check(
        input.sha256 === page.asset.sha256 && input.attempt === a.id && a.digest === input.sha256,
        'wrong_image'
      );
      if (action === 'revise') {
        check(validPrompt(input.prompt) && input.prompt !== page.prompt, 'prompt');
        a.rejected = true;
        a.prompt = page.prompt;
        page.prompt = input.prompt;
        delete page.asset;
        await save();
        await log('pixel_rejected', { page: n, attempt: a.id });
        check(page.attempts.length < 2, 'image_incomplete');
        return result('render', { page: n });
      }
      check(input.pixels === true && input.text === true && input.privacy === true, 'pixel_check');
      page.accepted = stamp();
      a.review = sha(JSON.stringify([a.id, a.promptHash, a.plan, a.page, a.digest, page.accepted]));
      checkPage(state, page, index);
      await save();
      await log('pixel_checked', { page: n, sha256: input.sha256 });
      return result(n === state.pages.length ? 'commit' : 'render', { checked: n });
    }
    return result('inspect', {
      page: n,
      attempt: a.id,
      ...page.asset,
      file: path.join(dir, page.asset.file),
    });
  }
  if (a?.pending)
    return result('reconcile', {
      page: n,
      attempt: a.id,
      requestedAt: a.requestedAt,
      promptHash: a.promptHash,
    });
  if (a?.failure || page.attempts.length >= 2)
    return result('incomplete', {
      page: n,
      attempt: a?.id,
      reason: a?.failure || 'image_incomplete',
    });
  return result('render', { page: n });
}
module.exports = { inspect, imageStep, checkPage, planDigest, cached };
