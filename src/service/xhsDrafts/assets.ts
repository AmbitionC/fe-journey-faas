import { Provide } from '@midwayjs/core';
import { Worker } from 'worker_threads';
import { OssService } from '../content/oss';
import { DraftError, ImageRef, sha } from './model';
import { badImage, cleanImage } from './codec';

export { imageBytes, cleanImage } from './codec';

type Encoded = ReturnType<typeof cleanImage>;
const processing = new Map<string, Promise<Encoded>>();
const busy = () => new DraftError('图片处理暂不可用，请稍后重试', 503);

// Limit CPU work on the shared web function. Never fall back to decoding on the event loop.
export function prepareImage(raw: Buffer, folder: string) {
  const key = folder + ':' + sha(raw);
  const existing = processing.get(key);
  if (existing) return existing;
  if (processing.size >= 2) return Promise.reject<Encoded>(busy());
  const task = new Promise<Encoded>((resolve, reject) => {
    const entry = require.resolve('./codec');
    const worker = new Worker(entry, {
      env: {},
      // Only the source-level tests use ts-node. FC runs the compiled sibling.
      execArgv: entry.endsWith('.ts')
        ? [
            '--no-experimental-strip-types',
            '-r',
            'ts-node/register/transpile-only',
          ]
        : [],
      resourceLimits: { maxOldGenerationSizeMb: 192 },
      workerData: { raw, folder },
    });
    const timer = setTimeout(() => void worker.terminate(), 12000);
    let answer: Encoded | null | undefined;
    worker.once('message', result => {
      answer = result;
    });
    worker.once('error', () => {
      answer = undefined;
    });
    worker.once('exit', code => {
      clearTimeout(timer);
      if (code || answer === undefined) return reject(busy());
      if (!answer) return reject(badImage());
      resolve({ image: answer.image, bytes: Buffer.from(answer.bytes) });
    });
  }).finally(() => processing.delete(key));
  processing.set(key, task);
  return task;
}

const keyFor = (folder: string, image: ImageRef) =>
  `xhs-private/${folder}/${image.id}.${image.format}`;

@Provide()
export class XhsDraftAssets {
  private oss = new OssService(true);

  async read(folder: string, image: ImageRef) {
    try {
      const bytes = await this.oss.readPrivate(
        keyFor(folder, image),
        image.size
      );
      if (
        !Buffer.isBuffer(bytes) ||
        bytes.length !== image.size ||
        sha(bytes) !== image.digest
      )
        throw new Error();
      return bytes;
    } catch {
      throw new DraftError('私有图片读取或完整性检查失败，请重试', 503);
    }
  }

  async put(folder: string, image: ImageRef, bytes: Buffer) {
    try {
      await this.oss.putPrivate(
        keyFor(folder, image),
        bytes,
        `image/${image.format}`
      );
      await this.read(folder, image);
    } catch {
      throw new DraftError('私有图片未通过存储校验，请重试', 503);
    }
  }

  async verify(folder: string, images: ImageRef[]) {
    // Bound peak memory while checking all files before human confirmation.
    for (let i = 0; i < images.length; i += 3)
      await Promise.all(
        images.slice(i, i + 3).map(image => this.read(folder, image))
      );
  }
}
