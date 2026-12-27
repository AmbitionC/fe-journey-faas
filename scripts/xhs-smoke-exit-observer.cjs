'use strict';
// Test-only observer, no imports from the archived app, no original stack emitted.
const fs = require('node:fs');
function emit(event, code, stack) {
  try {
    const categories = [];
    for (const line of String(stack || '').split('\n').slice(1, 13)) {
      const match = line.match(/(?:\/app\/(server\.js|node_modules\/(?:@midwayjs\/(?:core|faas|fc-starter)|typeorm)\/[^\s():]+|dist\/[^\s():]+)|node:internal\/[^\s():]+|\/xhs-observer\.cjs):(\d{1,6}):\d+/);
      if (!match) { categories.push('other:0'); continue; }
      const p = match[1] || '';
      const category = p === 'server.js' ? 'server' : p.startsWith('node_modules/@midwayjs/core/') ? 'midwayCore' : p.startsWith('node_modules/@midwayjs/faas/') ? 'midwayFaas' : p.startsWith('node_modules/@midwayjs/fc-starter/') ? 'midwayFc' : p.startsWith('node_modules/typeorm/') ? 'typeorm' : p === 'dist/eval/cli.js' ? 'evalCli' : p.startsWith('dist/') ? 'dist' : line.includes('node:internal/') ? 'nodeInternal' : 'observer';
      categories.push(category+':'+match[2]);
    }
    const n = Number.isInteger(code) && code >= 0 && code <= 255 ? code : 0;
    fs.writeSync(2, 'XHS_DIAG '+event+' '+n+' '+categories.join(',')+'\n');
  } catch (_) {}
}
const original = process.exit;
process.exit = function (...args) { try { emit('exit', args[0], new Error().stack); } catch (_) {} return Reflect.apply(original, this, args); };
process.on('uncaughtExceptionMonitor', (err) => { try { emit('uncaught', 1, err && err.stack); } catch (_) {} });
process.on('exit', code => emit('event', code, ''));
emit('loaded', 0, '');
