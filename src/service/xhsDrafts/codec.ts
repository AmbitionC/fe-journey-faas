import { isMainThread, parentPort, workerData } from 'worker_threads';
import * as jpeg from 'jpeg-js';
import { DraftError, ImageRef, sha } from './model';

const png = require('pngjs').PNG.sync;
const LIMIT = 4 * 1024 * 1024;
const MAX_PIXELS = 8000000;
export const badImage = () =>
  new DraftError(
    '请上传完整的 PNG 或 JPG 静态图片（128 至 4096 像素，不超过 800 万像素、4 MB）'
  );

function dimensions(width: number, height: number) {
  if (
    Math.min(width, height) < 128 ||
    Math.max(width, height) > 4096 ||
    width * height > MAX_PIXELS
  )
    throw badImage();
}

// Bound the decoder before inflation. Reject duplicate headers, animations and trailers.
function validatePng(buf: Buffer) {
  if (
    buf.readUInt32BE(8) !== 13 ||
    buf.toString('latin1', 12, 16) !== 'IHDR' ||
    buf[28] !== 0 ||
    buf[24] !== 8
  )
    throw badImage();
  dimensions(buf.readUInt32BE(16), buf.readUInt32BE(20));
  for (let offset = 33; offset + 12 <= buf.length; ) {
    const name = buf.toString('latin1', offset + 4, offset + 8);
    const length = buf.readUInt32BE(offset);
    offset += length + 12;
    if (name === 'IHDR' || name === 'acTL') throw badImage();
    if (name === 'IEND') {
      if (length || offset !== buf.length) throw badImage();
      return;
    }
  }
  throw badImage();
}

export function imageBytes(data: unknown): Buffer {
  if (typeof data !== 'string' || data.length > 4 * Math.ceil(LIMIT / 3))
    throw badImage();
  const buf = Buffer.from(data, 'base64');
  if (buf.length < 40 || buf.length > LIMIT || buf.toString('base64') !== data)
    throw badImage();
  return buf;
}

export function cleanImage(
  buf: Buffer,
  folder: string
): { image: ImageRef; bytes: Buffer } {
  try {
    const isPng = buf
      .subarray(0, 8)
      .equals(Buffer.from('89504e470d0a1a0a', 'hex'));
    if (isPng) validatePng(buf);
    else if (
      buf.readUInt16BE(0) !== 0xffd8 ||
      buf.readUInt16BE(buf.length - 2) !== 0xffd9
    )
      throw badImage();
    const { data, width, height } = isPng
      ? png.read(buf, { checkCRC: true })
      : jpeg.decode(buf, {
          tolerantDecoding: false,
          maxMemoryUsageInMB: 128,
          maxResolutionInMP: 8,
        });
    dimensions(width, height);
    // Re-encode only pixel data. No client filenames, comments, EXIF/GPS or ancillary data.
    const pixels = { data, width, height };
    const bytes: Buffer = isPng
      ? png.write(pixels)
      : jpeg.encode(pixels, 95).data;
    if (bytes.length > LIMIT) throw badImage();
    const digest = sha(bytes);
    // An opaque ID is scoped per draft and cannot be reused as a preview digest.
    return {
      bytes,
      image: {
        id: sha(folder + ':' + digest),
        digest,
        original: sha(buf),
        format: isPng ? 'png' : 'jpeg',
        size: bytes.length,
        width,
        height,
      },
    };
  } catch {
    throw badImage();
  }
}

// This entry point also runs in a short-lived worker with no inherited environment.
if (!isMainThread && require.main === module) {
  try {
    const { image, bytes } = cleanImage(
      Buffer.from(workerData.raw),
      workerData.folder
    );
    const copy = Uint8Array.from(bytes);
    parentPort.postMessage({ image, bytes: copy }, [copy.buffer]);
  } catch {
    parentPort.postMessage(null);
  }
}
