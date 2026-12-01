import * as assert from 'assert';
import { AnnotationService } from '../src/service/annotation';
import { AnnotationHTTPService } from '../src/function/annotation';

/**
 * 2026-12-01：文章划线/笔记是公开接口，旧实现把作者 userId（即手机号）原样回给所有人，
 * 写/删接口又「body.userId 优先」——拿到手机号就能冒名写、删别人的划线。
 */
const rows = [
  { id: 1, userId: '13800000001', nickName: 'A', type: 'note' },
  { id: 2, userId: '13800000002', nickName: 'B', type: 'highlight' },
];

function service() {
  const s = new AnnotationService();
  (s as any).annotationModel = {
    find: async () => rows.map(r => ({ ...r })),
    findOneBy: async ({ id }) => rows.find(r => r.id === id),
    remove: async () => undefined,
  };
  return s;
}

describe('文章划线不泄露手机号', () => {
  it('游客拿到的列表里没有任何 userId', async () => {
    const list = await service().getAnnotations('k', 'knowledge');
    assert.deepStrictEqual(
      list.map(i => i.userId),
      ['', '']
    );
    assert.ok(list.every(i => i.mine === false));
  });

  it('登录用户只看得到自己那条的 userId，并标 mine', async () => {
    const list = await service().getAnnotations('k', 'knowledge', '13800000001');
    assert.deepStrictEqual(
      list.map(i => [i.userId, i.mine]),
      [
        ['13800000001', true],
        ['', false],
      ]
    );
  });
});

describe('写/删划线只认登录态', () => {
  function handler(userInfo?: { userId: string }) {
    const h = new AnnotationHTTPService();
    (h as any).ctx = { userInfo };
    (h as any).annotationService = service();
    return h;
  }

  it('请求体里塞别人的 userId 删不掉别人的划线', async () => {
    await assert.rejects(
      handler({ userId: '13800000009' }).deleteAnnotation({
        id: 1,
        userId: '13800000001',
      } as any),
      /只能删除自己的标注/
    );
  });

  it('未登录不能写也不能删', async () => {
    await assert.rejects(
      handler().deleteAnnotation({ id: 1, userId: '13800000001' } as any),
      /请先登录/
    );
    await assert.rejects(
      handler().createAnnotation({ userId: '13800000001' } as any),
      /请先登录/
    );
  });
});
