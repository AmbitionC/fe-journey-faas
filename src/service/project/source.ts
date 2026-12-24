import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/**
 * 项目实战「源码下载」（会员权益）。
 *
 * 老客户端按包名领取随函数发布的存量版本。带 release 的请求定位到项目自己的
 * 不可变私有对象。发布前在私有仓验证包体，接口只核对元数据，不下载、不上传。
 */

export interface SourceProject {
  /** 下载时另存为的文件名 */
  filename: string;
  /** both 兼容存量页面。required 只接受前端明确引用的独立发行包。 */
  pinned?: 'both' | 'required';
}

/** 已开放源码下载的项目。只允许显式登记的项目。 */
export const SOURCE_PROJECTS: Record<string, SourceProject> = {
  'general-agent': { filename: 'agent-journey-general-agent.zip' },
  'eval-evolve': { filename: 'agent-journey-eval-evolve.zip', pinned: 'both' },
  'data-agent': { filename: 'agent-journey-data-agent.zip', pinned: 'required' },
  'sre-agent': { filename: 'agent-journey-sre-agent.zip', pinned: 'required' },
  'return-agent': { filename: 'agent-journey-return-agent.zip', pinned: 'required' },
  'agent-sandbox': { filename: 'agent-journey-agent-sandbox.zip' },
};

export const SOURCE_URL_EXPIRES_SEC = 3600;
export const RELEASE_URL_EXPIRES_SEC = 300;

export function sourceZipPath(projectId: string, root: string = process.cwd()): string {
  return path.join(root, 'project-source', `${projectId}.zip`);
}

export interface SourcePackage {
  buf: Buffer;
  objKey: string;
}

const cache = new Map<string, SourcePackage>();

/** 读出代码包里的 zip；没有就返回 null。 */
export function loadSourcePackage(projectId: string, root?: string): SourcePackage | null {
  const file = sourceZipPath(projectId, root);
  const hit = cache.get(file);
  if (hit) return hit;
  let buf: Buffer;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return null;
  }
  if (!buf.length) return null;
  const digest = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
  const pkg = { buf, objKey: `project-source/${projectId}/${digest}.zip` };
  cache.set(file, pkg);
  return pkg;
}

type ReleaseMeta = { sha256: string; size: number; type: string } | null;
// 只合并进行中的同版本查询，不缓存校验结果。不同版本同时等待的 HEAD 数量也有上限。
const inFlight = new Map<string, Promise<ReleaseMeta>>();

// 一名会员的多个并发点击最多占用一个不同版本的查询。只保存进行中的映射。
const readingByMember = new Map<string, string>();

export async function readRelease(member: string, key: string, load: () => Promise<ReleaseMeta>): Promise<ReleaseMeta> {
  const reading = readingByMember.get(member);
  if (reading !== undefined) return reading === key ? inFlight.get(key) || null : null;
  const pending = inFlight.get(key);
  if (pending) return pending;
  if (inFlight.size >= 8) return null;
  const current = Promise.resolve().then(load).catch(() => null);
  inFlight.set(key, current);
  readingByMember.set(member, key);
  try {
    return await current;
  } finally {
    inFlight.delete(key);
    readingByMember.delete(member);
  }
}
