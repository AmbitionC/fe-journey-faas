import {
  createHmac,
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from 'crypto';
import { ResumeDocument, check } from './input';
import { PROMPT_VERSION } from './prompt';
import { Reports } from './report';

export const KEY_VERSION = 1;
export class ReportVault {
  private readonly root: Buffer;
  constructor(base64: string) {
    this.root = Buffer.from(base64 || '', 'base64');
    check(
      this.root.length === 32 && this.root.toString('base64') === base64,
      'UNAVAILABLE'
    );
  }

  private derive(purpose: string) {
    return createHmac('sha256', this.root)
      .update('resume:v1:' + purpose)
      .digest();
  }
  owner(userId: string) {
    return this.derive('owner:' + userId).toString('hex');
  }
  digest(owner: string, doc: ResumeDocument) {
    return createHmac('sha256', this.derive('document:' + owner))
      .update(
        JSON.stringify([
          PROMPT_VERSION,
          doc.format,
          doc.blocks.map(b => [b.id, b.page, b.text]),
          doc.pages?.map(p => [p.chars, p.lines, p.small, p.columns]),
          doc.paragraphs,
          doc.tables,
          doc.flags.map(f => [f.type, f.position]).sort(),
        ])
      )
      .digest('hex');
  }
  seal(
    owner: string,
    id: string,
    scope: keyof Reports,
    value: Reports[keyof Reports]
  ) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.derive('report'), iv);
    cipher.setAAD(Buffer.from([KEY_VERSION, owner, id, scope].join(':')));
    const data = Buffer.concat([
      cipher.update(JSON.stringify(value), 'utf8'),
      cipher.final(),
    ]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]);
  }
  open(
    owner: string,
    id: string,
    scope: keyof Reports,
    cipher: Buffer,
    version: number
  ) {
    check(version === KEY_VERSION && Buffer.isBuffer(cipher), 'UNAVAILABLE');
    const read = createDecipheriv(
      'aes-256-gcm',
      this.derive('report'),
      cipher.subarray(0, 12)
    );
    read.setAAD(Buffer.from([version, owner, id, scope].join(':')));
    read.setAuthTag(cipher.subarray(12, 28));
    const report = JSON.parse(
      Buffer.concat([read.update(cipher.subarray(28)), read.final()]).toString(
        'utf8'
      )
    );
    check(report.access === scope, 'UNAVAILABLE');
    return report;
  }
}
