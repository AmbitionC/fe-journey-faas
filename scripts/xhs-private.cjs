'use strict';
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const stamp = () => new Date().toISOString();
const check = (ok, reason) => {
  if (!ok) throw Object.assign(Error(reason), { reason });
};

async function privateDir(dir) {
  check(path.isAbsolute(dir) && path.resolve(dir) === dir, 'private_directory');
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const st = await fs.lstat(dir);
  check(
    st.isDirectory() &&
      st.uid === process.getuid() &&
      !(st.mode & 0o077) &&
      (await fs.realpath(dir)) === dir,
    'private_directory'
  );
}

async function regular(file, root, limit, fresh = 0, bornFresh = false) {
  const resolved = await fs.realpath(file);
  check(
    path.resolve(file) === resolved && resolved.startsWith((await fs.realpath(root)) + path.sep),
    'path'
  );
  const fd = await fs.open(
    resolved,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    const st = await fd.stat();
    check(
      st.isFile() &&
        st.uid === process.getuid() &&
        st.nlink === 1 &&
        st.size > 0 &&
        st.size <= limit &&
        st.mtimeMs >= fresh &&
        (!bornFresh || (st.birthtimeMs >= fresh && st.ctimeMs >= fresh)),
      'file'
    );
    const data = await fd.readFile();
    check(data.length === st.size, 'file');
    return data;
  } finally {
    await fd.close();
  }
}
async function atomic(file, data) {
  const temp = file + '.' + randomUUID();
  const fd = await fs.open(temp, 'wx', 0o600);
  try {
    await fd.writeFile(data);
    await fd.sync();
  } finally {
    await fd.close();
  }
  await fs.rename(temp, file);
  const folder = await fs.open(path.dirname(file), 'r');
  try {
    await folder.sync();
  } finally {
    await folder.close();
  }
}
async function readState(file) {
  try {
    return JSON.parse((await regular(file, path.dirname(file), 1024 * 1024)).toString());
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}
async function logEvent(dir, event, fields = {}) {
  const fd = await fs.open(
    path.join(dir, 'events.jsonl'),
    constants.O_CREAT |
      constants.O_APPEND |
      constants.O_WRONLY |
      constants.O_NOFOLLOW |
      constants.O_NONBLOCK,
    0o600
  );
  try {
    const st = await fd.stat();
    check(
      st.isFile() && st.uid === process.getuid() && st.nlink === 1 && !(st.mode & 0o077),
      'private_log'
    );
    await fd.writeFile(JSON.stringify({ at: stamp(), event, ...fields }) + '\n');
    await fd.sync();
  } finally {
    await fd.close();
  }
}
async function locked(dir, run) {
  await privateDir(dir);
  // The child locks the *inherited descriptor*. Close or SIGKILL releases it.
  // Do not unlink the inode while other processes may already have it open.
  const fd = await fs.open(
    path.join(dir, '.lock'),
    constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o600
  );
  try {
    const st = await fd.stat();
    check(
      st.isFile() && st.nlink === 1 && st.uid === process.getuid() && !(st.mode & 0o077),
      'private_lock'
    );
    const darwin = process.platform === 'darwin';
    // Linux is only used by unit tests. The CLI entry requires a local Mac.
    const { status } = spawnSync(
      darwin ? '/usr/bin/lockf' : '/usr/bin/flock',
      darwin ? ['-s', '-t', '0', '3'] : ['-n', '3'],
      { stdio: ['ignore', 'ignore', 'ignore', fd.fd], env: {}, timeout: 3000 }
    );
    check(status === 0, status === (darwin ? 75 : 1) ? 'busy' : 'lock_unavailable');
    return await run();
  } finally {
    await fd.close();
  }
}
module.exports = { sha, stamp, check, privateDir, regular, atomic, readState, logEvent, locked };
