'use strict';
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const {
  sha,
  stamp,
  check,
  atomic,
  privateDir,
  readState,
  locked,
  logEvent,
} = require('./xhs-private.cjs');
const { choose, prepare, brief } = require('./xhs-sources.cjs');
const { imageStep, checkPage, planDigest, cached, inspect } = require('./xhs-native.cjs');
const { shanghaiDay, client } = require('./xhs-daily.cjs');
const channels = ['interview', 'traffic'];
const actions = [
  'run',
  'next',
  'plan',
  'render',
  'capture',
  'accept',
  'revise',
  'unavailable',
  'retry',
  'commit',
  'stop',
];
const hostURL = 'https://fe-journey-main-ktantdfjcs.cn-hangzhou.fcapp.run';

async function commit(scope, state, api, current, dir) {
  const hashes = [],
    expectedDigests = [];
  for (const [i, page] of state.pages.entries()) {
    checkPage(state, page, i);
    const info = inspect(await cached(dir, page));
    check(info.readback === (page.asset.readback || state.receipt?.readback[i]), 'cache_changed');
    hashes.push(info.sha256);
    expectedDigests.push(info.readback);
  }
  const edition = {
    source: state.source,
    tool: 'image_gen',
    prompts: state.pages.map(p => sha(p.prompt)),
  };
  const { title, body, tags } = state;
  let draft = await api('command', {
    ...scope,
    action: 'daily',
    revision: current?.revision || 0,
    title,
    body,
    tags,
    sources: [],
    expected: hashes.length,
    hashes,
    edition,
  });
  const writable = d =>
    d &&
    !d.protected &&
    d.origin === 'daily' &&
    d.status === 'draft' &&
    !d.reviewed &&
    d.edition === true;
  check(writable(draft) && draft.expected === hashes.length, 'conflict');
  const upload = async (i, repair = false) => {
    const bytes = await cached(dir, state.pages[i]);
    draft = await api('upload', {
      ...scope,
      mode: 'daily',
      revision: draft.revision,
      repair,
      dataBase64: bytes.toString('base64'),
    });
    check(writable(draft) && (repair || draft.images.length === i + 1), 'conflict');
  };
  for (let i = draft.images.length; i < hashes.length; i++) await upload(i);
  const previewDigests = [];
  const read = async i => {
    const picture = draft.images[i];
    const bytes = await api('image', { ...scope, id: picture.id, revision: draft.revision });
    check(bytes.length === picture.size && sha(bytes) === expectedDigests[i], 'storage');
    return sha(bytes);
  };
  for (let i = 0; i < hashes.length; i++) {
    try {
      previewDigests.push(await read(i));
    } catch (e) {
      if (e.status !== 503) throw e;
      if (draft.failureCode !== 'storage') {
        // Ask the server to verify and record a real storage issue. A timeout alone
        // cannot authorize replacing an existing file.
        await api('command', { ...scope, action: 'verify', revision: draft.revision }).catch(
          () => {}
        );
        throw e;
      }
      await upload(i, true);
      previewDigests.push(await read(i));
    }
  }
  const final = await api('command', {
    ...scope,
    action: 'verify',
    revision: draft.revision,
    previewDigests,
  });
  check(final.ready && !final.failureCode && final.images.length === hashes.length, 'storage');
  return { revision: final.revision, readback: previewDigests };
}

function stageFailure(reason) {
  if (
    [
      'source',
      'source_changed',
      'source_exhausted',
      'no_catalog',
      'unapproved_source',
      'discussion',
      'coverage',
      'context',
      'structure',
    ].includes(reason)
  )
    return 'source';
  if (['copy', 'prompt', 'copy_unavailable'].includes(reason)) return 'copy';
  if (
    [
      'dimensions',
      'oversize',
      'duplicate_image',
      'image_unavailable',
      'image_incomplete',
      'pixel_check',
      'invalid_image',
    ].includes(reason)
  )
    return 'image';
}

async function step({
  directory,
  day,
  channel,
  api,
  home,
  generated,
  flatGenerated,
  action,
  input = {},
  thread,
  trigger = 'manual',
}) {
  check(
    actions.includes(action) &&
      channels.includes(channel) &&
      day === shanghaiDay() &&
      path.isAbsolute(directory),
    'scope'
  );
  const scope = { day, channel, slot: 1 };
  const dir = path.join(directory, day, channel);
  return locked(dir, async () => {
    const file = path.join(dir, 'manifest.json');
    let state, current;
    const save = () => atomic(file, JSON.stringify(state, null, 2) + '\n');
    const log = (event, fields = {}) => logEvent(dir, event, fields);
    const result = (stage, extra = {}) => ({ ...scope, stage, ...extra });
    try {
      // Cache an already requested native result even if the writer lease expired
      // while the tool was running. This step cannot touch the API. All planning,
      // acceptance and commits re-read the current, protected server state.
      if (action !== 'capture') current = await api('detail', scope);
      if (
        current?.protected ||
        current?.origin === 'manual' ||
        current?.status === 'published' ||
        current?.reviewed ||
        (current?.hasCopy && !current.edition)
      )
        return result('protected', { revision: current.revision });
      if (current?.ready) {
        const row = await api('command', {
          ...scope,
          action: 'verify',
          revision: current.revision,
        });
        check(row.ready && !row.failureCode, 'storage');
        // A previous verify response may have been lost after the atomic insert.
        // Only reconcile the exact same manifest. No new render or upload is needed.
        if (action === 'run') {
          state = await readState(file);
          if (
            state?.version === 2 &&
            !state.receipt &&
            state.scope.day === day &&
            state.scope.channel === channel &&
            state.scope.slot === 1 &&
            state.frozen === planDigest(state) &&
            state.pages.every(p => p.accepted)
          ) {
            state.receipt = await commit(scope, state, api, row, dir);
            await save();
            await log('reconciled', { revision: state.receipt.revision });
          }
        }
        return result('kept', { revision: row.revision });
      }
      state = await readState(file);
      check(!current?.hasCopy || (state && current.edition), 'conflict');
      if (action === 'stop') {
        check(
          ['source', 'copy_unavailable', 'image_unavailable'].includes(input.reason),
          'failure_code'
        );
        check(false, input.reason);
      }
      if (!state) {
        check(['run', 'next', 'plan'].includes(action), 'no_plan');
        const selected = await choose(directory, channel, day, home, input.sourceHash);
        if (action !== 'plan') {
          const view = path.join(dir, 'source-view.json');
          await atomic(view, JSON.stringify(brief(selected), null, 2) + '\n');
          return result('compose', { file: view, sourceHash: selected.source.sourceHash });
        }
        const plan = await prepare(input, selected);
        state = { version: 2, scope, createdAt: stamp(), ...plan };
        state.frozen = planDigest(state);
        await save();
        await log('planned', { pages: state.pages.length, plan: state.frozen });
      } else {
        check(
          action !== 'plan' &&
            state.scope.day === day &&
            state.scope.channel === channel &&
            state.scope.slot === 1 &&
            ((state.version === 2 && state.frozen === planDigest(state)) ||
              (state.version === 1 && state.receipt && current?.hasCopy && current.edition)),
          'frozen'
        );
      }
      const index = state.pages.findIndex(p => !p.accepted);
      if (index < 0) {
        if (action === 'next') return result('commit');
        check(action === 'commit' || action === 'run', 'all_checked');
        const receipt = await commit(scope, state, api, current, dir);
        state.receipt = receipt;
        await save();
        await log('ready', { revision: receipt.revision });
        return result('ready', receipt);
      }
      return await imageStep({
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
      });
    } catch (e) {
      const reason = e.reason || 'request_failed';
      const failure = stageFailure(reason);
      if (
        failure &&
        current !== undefined &&
        !current?.hasCopy &&
        current?.failureCode !== failure
      ) {
        await api('command', {
          ...scope,
          action: 'failed',
          revision: current?.revision || 0,
          failure,
          expected: state?.pages.length || 1,
        }).catch(() => log('failure_not_saved', { failure }));
      }
      await log('failed', { trigger, reason, http: Number(e.status) || undefined });
      throw e;
    }
  });
}

// Only the bootstrap call receives the existing administrative credential.
// The producer uses a short-lived, same-day, draft-only capability.
async function writer({ base, directory, day, admin }) {
  const dir = path.join(directory, day);
  const lease = await locked(dir, async () => {
    const file = path.join(dir, '.writer-' + sha(base).slice(0, 16));
    const existing = await readState(file);
    const valid = l =>
      l?.day === day && l.expires > Date.now() + 30000 && /^xdw_[a-f0-9]{64}$/.test(l.token);
    if (valid(existing)) return existing;
    check(admin, 'writer_authorization');
    const issued = await client(base, admin)('lease', {});
    check(valid(issued), 'writer_authorization');
    await atomic(file, JSON.stringify(issued));
    return issued;
  });
  const api = client(base, lease.token);
  return (route, data) => {
    check(
      day === shanghaiDay() &&
        data.day === day &&
        data.slot === 1 &&
        channels.includes(data.channel) &&
        (route === 'detail' ||
          route === 'image' ||
          (route === 'upload' && data.mode === 'daily') ||
          (route === 'command' && ['failed', 'daily', 'verify'].includes(data.action))),
      'writer_scope'
    );
    return api(route, data);
  };
}

async function main([target, action = 'run', channel, ...extra]) {
  const env = process.env;
  const base = env.XHS_DRAFT_BASE;
  const local = target === 'local' && /^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(base);
  const live =
    target === 'live' && env.XHS_DRAFT_ENABLED === '1' && env.XHS_DRAFT_PERSONAL_MAC === '1';
  const thread = env.CODEX_THREAD_ID;
  const onMac =
    process.platform === 'darwin' &&
    !!thread &&
    !env.CI &&
    !env.SSH_CONNECTION &&
    !env.SSH_TTY &&
    !env.SSH_CLIENT &&
    !env.CODESPACES &&
    !env.CODEX_REMOTE;
  if (action === 'doctor') {
    const codec = await fs
      .access(path.resolve(__dirname, '../dist/service/xhsDrafts/codec.js'))
      .then(
        () => true,
        () => false
      );
    console.log(
      JSON.stringify({
        day: shanghaiDay(),
        timeZone: 'Asia/Shanghai',
        localTime: '11:00',
        channels,
        slot: 1,
        onMac,
        codec,
        dayPinned: env.XHS_DRAFT_DAY === shanghaiDay(),
        personalMacConfirmed: env.XHS_DRAFT_PERSONAL_MAC === '1',
        enabled: onMac && (local || live),
        configuredHome: !!env.XHS_DRAFT_HOME,
        bootstrapCredential: !!(local ? env.XHS_DRAFT_LOCAL_TOKEN : env.XHS_DRAFT_ADMIN_TOKEN),
        hostTool: 'image_gen',
        toolVersion: null,
        registeredByCLI: false,
      })
    );
    return;
  }
  check(onMac && (local || live), 'disabled');
  const home = await fs.realpath(os.homedir());
  const directory = env.XHS_DRAFT_HOME;
  check(
    directory && directory.startsWith(home + '/') && path.resolve(directory) === directory,
    'private_directory'
  );
  check((await fs.realpath(directory).catch(() => null)) === directory, 'private_directory');
  // Separate host calls may straddle midnight. Only local fixtures may omit the
  // day. A live continuation cannot accidentally reserve tomorrow's slot.
  const day = env.XHS_DRAFT_DAY || (local && shanghaiDay());
  check(
    !extra.length &&
      actions.includes(action) &&
      day === shanghaiDay() &&
      (channel ? channels.includes(channel) : ['run', 'next'].includes(action)),
    'scope'
  );
  const trigger = env.XHS_DRAFT_TRIGGER || 'manual';
  check(['manual', 'scheduled', 'resume'].includes(trigger), 'trigger');
  process.umask(0o077);
  await privateDir(directory);
  const generated = path.resolve(env.CODEX_HOME || path.join(home, '.codex'), 'generated_images');
  const flatGenerated = path.join(home, 'generated_images');
  check(generated.startsWith(home + '/'), 'native_path');
  const admin = local ? env.XHS_DRAFT_LOCAL_TOKEN : env.XHS_DRAFT_ADMIN_TOKEN;
  delete env.XHS_DRAFT_ADMIN_TOKEN;
  delete env.XHS_DRAFT_LOCAL_TOKEN;
  const runLog = (event, fields = {}) =>
    logEvent(directory, event, { trigger, day, action, ...fields });
  await runLog('start');
  let api;
  try {
    if (action !== 'capture')
      api = await writer({
        base: local ? base : hostURL,
        directory,
        day,
        admin,
      });
  } catch (e) {
    await runLog('blocked', {
      reason: e.reason || 'writer_unavailable',
      http: e.status,
    });
    throw e;
  }
  let input = {};
  if (['plan', 'capture', 'unavailable', 'retry', 'accept', 'revise', 'stop'].includes(action)) {
    try {
      let data = '';
      process.stdin.setEncoding('utf8');
      for await (const chunk of process.stdin) {
        data += chunk;
        check(data.length <= 131072, 'input');
      }
      input = JSON.parse(data);
      check(input && typeof input === 'object' && !Array.isArray(input), 'input');
    } catch {
      await runLog('blocked', { reason: 'input' });
      check(false, 'input');
    }
  }
  for (const name of channel ? [channel] : channels) {
    let out;
    try {
      out = await step({
        directory,
        day,
        api,
        home,
        generated,
        flatGenerated,
        action,
        input,
        thread,
        trigger,
        channel: name,
      });
    } catch (e) {
      out = {
        day,
        channel: name,
        slot: 1,
        stage: 'blocked',
        reason: e.reason || 'request_failed',
        http: Number(e.status) || undefined,
      };
    }
    if (['blocked', 'reconcile', 'incomplete'].includes(out.stage)) process.exitCode = 1;
    await runLog('step', { channel: name, stage: out.stage, reason: out.reason, http: out.http });
    console.log(JSON.stringify(out));
    if ([401, 403].includes(out.http)) break;
  }
}
module.exports = { step, commit, writer, main };
