import { XhsDraftService } from '../src/service/xhsDrafts';
import { XhsDraftAssets } from '../src/service/xhsDrafts/assets';
import { RecordRow, Scope, stale } from '../src/service/xhsDrafts/model';
import { XhsDraftStore } from '../src/service/xhsDrafts/store';

export const source = {
  articleKey: 'test-article',
  title: '测试面经 · 本地模拟',
  question: '工具调用超时后，如何判断是否应该重试？',
};
export const scope = { day: '2026-12-25', channel: 'interview', slot: 1 };
export const content = {
  ...scope,
  title: '本地测试稿',
  body: '仅验证后台保存、复制和配图顺序。',
  tags: ['测试'],
  sources: [source],
  expected: 2,
};
export const plan = { enabled: true, slots: [{ ...scope, ...source, expected: 2 }] };

export function image(seed: number) {
  const width = 180,
    height = 240;
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const x = i % width,
      y = Math.floor(i / width);
    const stripe = Math.floor((x + y) / 30) % 2;
    data.set([32 + seed * 34, 112 + stripe * 32, 180 + seed * 10, 255], 4 * i);
  }
  return require('pngjs').PNG.sync.write({ data, width, height }) as Buffer;
}

const scopeKey = ({ day, channel, slot }: Scope) => [day, channel, slot].join('/');
export function memoryStore() {
  const all: RecordRow[] = [];
  const versions = (scope: Scope) => all.filter(r => scopeKey(r) === scopeKey(scope));
  return {
    all,
    current: async (s: Scope) => versions(s)[0],
    history: async (s: Scope) =>
      versions(s).map(r => ({
        revision: r.revision,
        actor: r.actor,
        action: r.action,
        failure: r.snapshot.failure,
        note: r.snapshot.reviewed?.note,
        at: r.at,
        ...(['feedback','topicFeedback'].includes(r.action) && r.snapshot.tasteEvent ? {
          tasteTarget: r.snapshot.tasteEvent.target,
          taste: r.snapshot.tasteEvent.taste,
          tasteFingerprint: r.snapshot.tasteEvent.fingerprint,
          topicId: r.snapshot.tasteEvent.topicId,
          tasteReason: r.snapshot.tasteEvent.reason,
        } : {}),
      })),
    append: async (row: RecordRow) => {
      if (versions(row).length + 1 !== row.revision) throw stale();
      all.unshift(JSON.parse(JSON.stringify(row)));
    },
    list: async () => ({ items: all.filter(r => versions(r)[0] === r), hasMore: false }),
  };
}

export function fixture(store?: XhsDraftStore) {
  const service = new XhsDraftService();
  const memory = memoryStore();
  service.store = store || (memory as any);
  service.questionIndex = { load: async () => ({ index: [{ ...source, questions: [source] }] }) } as any;
  const objects = new Map<string, Buffer>();
  const uploads: { key: string; headers: any }[] = [];
  const client = {
    acl: 'private',
    fail: false,
    async put(key: string, bytes: Buffer, opts: any) {
      if (this.fail) throw Error('do not expose diagnostic');
      uploads.push({ key, headers: opts.headers });
      objects.set(key, bytes);
    },
    async getObjectMeta(key: string) {
      return { res: { headers: { 'content-length': String(objects.get(key)?.length) } } };
    },
    async getACL() {
      return { acl: this.acl };
    },
    async get(key: string) {
      return { content: objects.get(key) };
    },
  };
  service.assets = new XhsDraftAssets();
  (service.assets as any).oss.client = client;
  const api = async (route: string, data: any) => {
    try {
      return await service[route](data, 'admin-1');
    } catch (err) {
      if (route === 'detail' && err.status === 404) return null;
      throw err;
    }
  };
  return { service, memory, uploads, client, objects, api };
}
