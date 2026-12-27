import { IncomingMessage, ServerResponse } from 'http';
import { SessionStore, rateLimit, requireOwner } from './auth';
import { Analyze } from './client';
import {
  check,
  errors,
  MAX_BODY_BYTES,
  parseInput,
  ResumeError,
  validId,
} from './input';
import { evidenceUnits, modelInput } from './prompt';
import { buildReport } from './report';
import { ReportStore } from './store';
import { ReportVault } from './vault';

export const ROUTE = '/api/resume/analyses';
const origins = new Set([
  'https://www.agent-journey.cn',
  'https://agent-journey.cn',
]);
export interface Runtime {
  sessions: SessionStore;
  vault: ReportVault;
  store: ReportStore;
  analyze: Analyze | null;
  member: (uid: string) => Promise<boolean>;
}

async function readJson(req: IncomingMessage) {
  check(
    /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(
      req.headers['content-type'] || ''
    ) && !req.headers['content-encoding'],
    'MEDIA'
  );
  check(Number(req.headers['content-length'] || 0) <= MAX_BODY_BYTES, 'SIZE');
  const raw = await new Promise<Buffer>((resolve, reject) => {
    let size = 0;
    const parts: Buffer[] = [];
    const timer = setTimeout(() => fail('INVALID'), 5000);
    function fail(code: 'SIZE' | 'INVALID') {
      clearTimeout(timer);
      req.removeListener('data', collect);
      req.resume();
      reject(new ResumeError(code));
    }
    function collect(chunk: Buffer) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) return fail('SIZE');
      parts.push(chunk);
    }
    req
      .on('data', collect)
      .once('end', () => {
        clearTimeout(timer);
        resolve(Buffer.concat(parts));
      })
      .once('aborted', () => fail('INVALID'))
      .once('error', () => fail('INVALID'));
  });
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new ResumeError('INVALID');
  }
}

const running = new Map<string, AbortController>();
const MAX_CONCURRENT = 2;

async function create(
  rt: Runtime,
  owner: string,
  req: IncomingMessage,
  member: boolean
) {
  check(rt.analyze, 'PAUSED');
  const { document: doc, requestId } = parseInput(await readJson(req));
  const units = evidenceUnits(doc);
  const input = modelInput(doc, units);
  const controller = new AbortController();
  const key = owner + ':' + requestId;
  try {
    const reservation = await rt.store.reserve(
      owner,
      requestId,
      doc,
      member,
      () => {
        if (running.size >= MAX_CONCURRENT || running.has(key)) return false;
        running.set(key, controller);
        return true;
      }
    );
    if (!reservation.claimed) return reservation.id;
    const { id } = reservation;
    let result: Awaited<ReturnType<Analyze>>;
    let reports: ReturnType<typeof buildReport>;
    try {
      result = await rt.analyze(input, units, controller.signal);
      reports = buildReport(doc, result.selection, units);
    } catch (e) {
      const code = e instanceof ResumeError ? e.code : 'UPSTREAM';
      await rt.store.finish(owner, id, { error: code });
      throw new ResumeError(code);
    }
    try {
      await rt.store.finish(owner, id, { reports, meta: result.meta });
    } catch {
      // Unknown commit outcome. Never automatically replay a paid provider call.
      try {
        await rt.store.finish(owner, id, { error: 'UNCERTAIN' });
      } catch {
        /* lease expiry is the fallback */
      }
      throw new ResumeError('UNCERTAIN');
    }
    return id;
  } finally {
    if (running.get(key) === controller) running.delete(key);
  }
}

async function dispatch(rt: Runtime, req: IncomingMessage, path: string) {
  const uid = await requireOwner(req.headers, rt.sessions);
  const owner = rt.vault.owner(uid);
  const id = path.startsWith(ROUTE + '/') ? path.slice(ROUTE.length + 1) : '';
  check(path === ROUTE || validId(id), 'MISSING');
  if (req.method === 'DELETE' && id) {
    // Deletion has a separate bucket so a saturated creation limit can't trap a user's report.
    await rateLimit(rt.sessions, 'delete:' + owner);
    await rt.store.remove(owner, id);
    running.get(owner + ':' + id)?.abort();
    return { deleted: true };
  }
  await rateLimit(rt.sessions, owner);
  if (req.method === 'GET' && !id) {
    await rt.store.purge();
    return { items: await rt.store.list(owner), accepting: !!rt.analyze };
  }
  const member = async () => (await rt.member(uid).catch(() => false)) === true;
  if (req.method === 'GET') return rt.store.get(owner, id, await member());
  check(req.method === 'POST' && !id, 'MISSING');
  const reportId = await create(rt, owner, req, await member());
  check((await requireOwner(req.headers, rt.sessions)) === uid, 'LOGIN');
  return rt.store.get(owner, reportId, await member());
}

/** Dedicated FC HTTP boundary, errors never reach the framework's body/error loggers. */
export async function handleResume(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  runtime: (req: IncomingMessage) => Promise<Runtime>,
  localOrigin?: string
) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Vary', 'Origin');
  try {
    const origin = req.headers.origin;
    check(
      !origin || origins.has(origin) || origin === localOrigin,
      'FORBIDDEN'
    );
    if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type,Authorization,token'
      );
      res.statusCode = 204;
      res.end();
      return;
    }
    check(!url.search, 'INVALID');
    const rt = await runtime(req);
    const data: any = await dispatch(rt, req, url.pathname);
    res.statusCode = data?.status === 'running' ? 202 : 200;
    res.end(JSON.stringify({ success: true, data }));
  } catch (err) {
    const code = err instanceof ResumeError ? err.code : 'UNAVAILABLE';
    const [status, message] = errors[code];
    res.statusCode = status;
    if (!req.complete) {
      res.setHeader('Connection', 'close');
      req.resume();
    }
    res.end(JSON.stringify({ success: false, code, message }));
  }
}
