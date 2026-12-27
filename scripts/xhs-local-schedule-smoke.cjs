'use strict';
// Personal-Mac only timing rehearsal: ephemeral loopback fixture, no social service,
// production credentials, persistent job, or provider call. Do not use this as a scheduler.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { shanghaiDay } = require('./xhs-daily.cjs');

async function main() {
  assert.equal(process.platform, 'darwin', 'personal Mac only');
  assert.match(process.version, /^v22\./);
  assert.ok(process.env.CODEX_THREAD_ID, 'local host only');
  assert.ok(!process.env.SSH_CONNECTION && !process.env.SSH_TTY && !process.env.CI);
  const node = await fs.realpath(process.execPath);
  const cwd = await fs.realpath(path.resolve(__dirname, '..'));
  const home = await fs.realpath(os.homedir());
  assert.ok(cwd.startsWith(home + '/'));
  const directory = await fs.mkdtemp(path.join(path.dirname(cwd), '.xhs-schedule-fixture-'));
  const day = shanghaiDay();
  const admin = 'synthetic-local-admin';
  const token = 'xdw_' + '9'.repeat(64);
  let leaseCalls = 0;
  const calls = [];
  const rows = Object.fromEntries(['interview', 'traffic'].map(channel => [
    channel, { day, channel, slot: 1, origin: 'daily', edition: true, hasCopy: true,
      ready: true, revision: 3, status: 'draft', expected: 1,
      images: [{ id: 'fixture-' + channel, size: 1 }] }
  ]));
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    try {
      assert.equal(req.socket.localAddress, '127.0.0.1');
      assert.equal(req.socket.remoteAddress, '127.0.0.1');
      const route = url.pathname.split('/').at(-1);
      let data = Object.fromEntries(url.searchParams);
      if (req.method === 'POST') {
        let input = ''; for await (const chunk of req) input += chunk;
        data = JSON.parse(input);
      }
      let result;
      if (route === 'lease') {
        assert.equal(req.headers.token, admin);
        leaseCalls++;
        result = { token, day, expires: Date.now() + 1800000 };
      } else {
        assert.equal(req.headers.token, token);
        assert.equal(data.day, day); assert.equal(Number(data.slot), 1);
        assert.ok(rows[data.channel]);
        calls.push([route, data.channel, data.action || null]);
        assert.ok(route === 'detail' || (route === 'command' && data.action === 'verify' && data.revision === 3));
        result = rows[data.channel];
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ success: true, data: result }));
    } catch {
      res.writeHead(400); res.end(JSON.stringify({ success: false }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const env = { HOME: home, CODEX_THREAD_ID: process.env.CODEX_THREAD_ID,
    XHS_DRAFT_HOME: directory, XHS_DRAFT_BASE: base, XHS_DRAFT_DAY: day,
    XHS_DRAFT_TRIGGER: 'scheduled', XHS_DRAFT_LOCAL_TOKEN: admin };
  const child = (args, runEnv = env) => new Promise((resolve, reject) => {
    const p = spawn(node, [path.join(cwd, 'scripts/xhs-daily.cjs'), '--library', ...args],
      { cwd, env: runEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    p.stdout.on('data', b => stdout += b);
    p.stderr.on('data', b => stderr += b);
    p.on('error', reject);
    p.on('exit', status => resolve({ status, stdout, stderr }));
  });
  try {
    const disabled = await child(['live', 'doctor'], { HOME: home, CODEX_THREAD_ID: process.env.CODEX_THREAD_ID });
    assert.equal(disabled.status, 0); assert.equal(JSON.parse(disabled.stdout).enabled, false);
    const local = await child(['local', 'doctor']);
    assert.equal(local.status, 0); assert.equal(JSON.parse(local.stdout).enabled, true);
    assert.equal(JSON.parse(local.stdout).codec, true);
    const planned = Date.now() + 1500;
    await new Promise(resolve => setTimeout(resolve, Math.max(0, planned - Date.now())));
    const started = Date.now();
    const first = await child(['local', 'run']);
    assert.equal(first.status, 0, first.stderr);
    const second = await child(['local', 'run']);
    assert.equal(second.status, 0, second.stderr);
    const parse = r => r.stdout.trim().split('\n').map(line => JSON.parse(line));
    for (const result of [parse(first), parse(second)]) {
      assert.deepEqual(result.map(r => [r.channel, r.stage, r.revision]), [['interview','kept',3],['traffic','kept',3]]);
    }
    assert.equal(leaseCalls, 1);
    assert.equal(calls.length, 8);
    for (const name of ['interview', 'traffic'])
      await assert.rejects(fs.access(path.join(directory, day, name, 'manifest.json')), { code:'ENOENT' });
    console.log(JSON.stringify({ scope:'loopback-only-existing-synthetic-drafts', nodeVersion:process.version,
      day, elapsedPastDueMs:started-planned, timerFired:started >= planned, defaultLiveDisabled:true,
      localDoctor:true, first:parse(first), retry:parse(second), leaseCalls,
      apiCalls:calls.length, generationCalls:0, productionCalls:0, persistentSchedule:false }));
  } finally {
    server.close(); server.closeAllConnections();
    await fs.rm(directory, { recursive:true, force:true });
  }
}
main().catch(e => { console.error(e.message); process.exitCode = 1; });
