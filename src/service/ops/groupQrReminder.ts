/**
 * 每周提醒 owner 换微信群二维码（2026-12-14 owner 要求）。
 *
 * 群码 7 天过期，owner 常忘记换。GitHub Actions 每周六、周日北京时间 10:00
 * 调 /ops/group-qr/remind（带 SYNC_SECRET），这里读 OSS 上 images/group.jpg 的
 * 最后修改时间：近 2 天内换过就不发，否则发一封提醒邮件，附管理后台上传入口。
 * 周日那次是补提醒：周六收到信还没换才会再发一封。
 */
import { sendEmail, SendResult } from '../notify/sender';

export const GROUP_QR_ADMIN_URL = 'https://front-end-journey-manager.vercel.app/group-qrcode';
/** 近这么多小时内换过就不提醒 */
export const FRESH_HOURS = 48;
/** 微信群码有效期 */
export const QR_VALID_DAYS = 7;

export type ReminderDecision =
  | { send: false; reason: 'fresh'; updatedAt: string; ageHours: number }
  | { send: true; reason: 'stale' | 'missing' | 'forced'; updatedAt: string | null; ageHours: number | null };

export function decideReminder(
  lastModified: string | null | undefined,
  now: Date,
  force = false
): ReminderDecision {
  const t = lastModified ? new Date(lastModified).getTime() : NaN;
  const known = Number.isFinite(t);
  const updatedAt = known ? new Date(t).toISOString() : null;
  const ageHours = known ? Math.max(0, Math.round(((now.getTime() - t) / 3600000) * 10) / 10) : null;
  if (force) return { send: true, reason: 'forced', updatedAt, ageHours };
  if (!known) return { send: true, reason: 'missing', updatedAt: null, ageHours: null };
  if (ageHours! < FRESH_HOURS) return { send: false, reason: 'fresh', updatedAt: updatedAt!, ageHours: ageHours! };
  return { send: true, reason: 'stale', updatedAt, ageHours };
}

/** 北京时间 12月14日 周日 18:05 */
export function fmtBeijing(iso: string): string {
  const d = new Date(new Date(iso).getTime() + 8 * 3600000);
  const wd = '日一二三四五六'[d.getUTCDay()];
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${d.getUTCMonth() + 1}月${d.getUTCDate()}日 周${wd} ${hh}:${mm}`;
}

export function buildReminderMail(d: ReminderDecision & { send: true }, test = false) {
  let status: string;
  if (!d.updatedAt) {
    status = '没查到线上群码文件（images/group.jpg），网站上的加群入口可能是空的。';
  } else {
    const ageDays = Math.floor((d.ageHours || 0) / 24);
    const expires = new Date(new Date(d.updatedAt).getTime() + QR_VALID_DAYS * 86400000).toISOString();
    const expired = (d.ageHours || 0) >= QR_VALID_DAYS * 24;
    status =
      `线上群码上次更新：${fmtBeijing(d.updatedAt)}（${ageDays} 天前）。` +
      (expired
        ? `按 7 天有效期算已经过期（${fmtBeijing(expires)} 到期），网站上的加群码现在扫不进去。`
        : `按 7 天有效期算会在 ${fmtBeijing(expires)} 过期。`);
  }
  const subject = `${test ? '[测试] ' : ''}该换微信群二维码了`;
  const html = `
<div style="font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;font-size:15px;line-height:1.7;color:#222">
  ${test ? '<p style="color:#888">这是一封测试邮件，用来确认每周提醒能收到。</p>' : ''}
  <p>${status}</p>
  <p>换法：在微信群里重新生成二维码，保存图片，然后到管理后台上传，会自动同步到 OSS。</p>
  <p><a href="${GROUP_QR_ADMIN_URL}" style="display:inline-block;padding:8px 16px;background:#2f6f4f;color:#fff;border-radius:6px;text-decoration:none">打开管理后台 · 群二维码</a></p>
  <p style="color:#888;font-size:13px">每周六、周日上午 10 点检查一次；近 2 天内换过就不会发这封信。</p>
</div>`;
  return { subject, html };
}

export async function sendReminder(
  env: Record<string, string | undefined>,
  mail: { subject: string; html: string },
  send: typeof sendEmail = sendEmail
): Promise<SendResult & { to?: string }> {
  const to = (env.PAY_NOTIFY_EMAIL || env.ALERT_SELFTEST_TO || '').trim();
  if (!to) return { sent: false, reason: 'no_recipient' };
  const r = await send({ to, ...mail });
  return { ...r, to: to.replace(/^(.{2}).*(@.*)$/, '$1***$2') };
}
