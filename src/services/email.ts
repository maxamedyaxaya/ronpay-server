import { createHash } from 'node:crypto';

import { emailTestMode, env } from '../lib/env.ts';
import { logger } from '../lib/logger.ts';

/**
 * Sends the 6-digit codes (CLAUDE.md §4.1). EMAIL_PROVIDER picks the service:
 *  - console: TEST MODE (until Brevo is set up), live or local. Nothing is sent; the last code
 *    is kept in memory for 15 minutes: the member sees their own confirm code (GET /dev/code)
 *    and the admin sees reset codes on the member's page.
 *  - brevo / resend: the real services, with an API key in .env.
 */
const CODE_MINUTES = 15;
const lastCodes = new Map<string, { code: string; at: number }>();
/** The newest code "sent" to this address in test mode, while it is still valid. */
export function testModeCode(email: string, purpose: 'confirm' | 'reset') {
  if (!emailTestMode) return null;
  const c = lastCodes.get(`${purpose}:${email.toLowerCase()}`);
  return c && Date.now() - c.at < CODE_MINUTES * 60_000 ? c.code : null;
}

const subjects = { confirm: 'Confirm your RoomPay email', reset: 'Your RoomPay password reset code' } as const;

export async function sendCode(to: string, purpose: 'confirm' | 'reset', code: string) {
  const subject = subjects[purpose];
  const what = purpose === 'confirm' ? 'confirm your email address' : 'reset your password';
  const text = `Your RoomPay code is ${code}. Use it to ${what}. It works for 15 minutes.\n\nIf you didn’t ask for this, you can ignore this email.`;
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;color:#111">
<p>Your RoomPay code is</p><p style="font-size:28px;font-weight:bold;letter-spacing:6px">${code}</p>
<p>Use it to ${what}. It works for 15 minutes.</p><p style="color:#666">If you didn’t ask for this, you can ignore this email.</p></div>`;

  if (env.EMAIL_PROVIDER === 'console') {
    lastCodes.set(`${purpose}:${to.toLowerCase()}`, { code, at: Date.now() });
    logger.info({ purpose }, 'email code created (test mode: not sent)');
    return;
  }
  const from = parseFrom(env.EMAIL_FROM);
  const res =
    env.EMAIL_PROVIDER === 'brevo'
      ? await fetch('https://api.brevo.com/v3/smtp/email', {
          method: 'POST',
          headers: { 'api-key': env.BREVO_API_KEY ?? '', 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ sender: from, to: [{ email: to }], subject, textContent: text, htmlContent: html }),
        })
      : await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { authorization: `Bearer ${env.RESEND_API_KEY ?? ''}`, 'content-type': 'application/json' },
          body: JSON.stringify({ from: env.EMAIL_FROM, to: [to], subject, text, html }),
        });
  if (!res.ok) {
    // The service's reason (e.g. "api key is not authorized"). It never contains the key or the code.
    const reason = (await res.text().catch(() => '')).slice(0, 300);
    // To compare the server's key with a working copy without showing it: its length and a short
    // fingerprint (first 8 characters of its SHA-256). Neither reveals the key.
    const key = (env.EMAIL_PROVIDER === 'brevo' ? env.BREVO_API_KEY : env.RESEND_API_KEY) ?? '';
    const keyCheck = { length: key.length, fingerprint: createHash('sha256').update(key).digest('hex').slice(0, 8) };
    logger.error({ status: res.status, provider: env.EMAIL_PROVIDER, reason, keyCheck }, 'email not sent');
    throw new Error('Email service refused the message');
  }
}

/** "RoomPay <hello@x.com>" → { name, email }. */
function parseFrom(from: string) {
  const m = /^(.*)<(.+)>$/.exec(from.trim());
  return m ? { name: m[1].trim() || 'RoomPay', email: m[2].trim() } : { name: 'RoomPay', email: from.trim() };
}
