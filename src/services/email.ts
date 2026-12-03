import { env, devTools } from '../lib/env.ts';
import { logger } from '../lib/logger.ts';

/**
 * Sends the 6-digit codes (CLAUDE.md §4.1). EMAIL_PROVIDER picks the service:
 *  - console: development only. Nothing is sent; the last code is kept in memory so the apps'
 *    test-mode box can show it (GET /dev/code). Never used in production.
 *  - brevo / resend: the real services, with an API key in .env.
 */
const lastCodes = new Map<string, string>();
export const devLastCode = (email: string, purpose: string) => (devTools ? (lastCodes.get(`${purpose}:${email}`) ?? null) : null);

const subjects = { confirm: 'Confirm your RoomPay email', reset: 'Your RoomPay password reset code' } as const;

export async function sendCode(to: string, purpose: 'confirm' | 'reset', code: string) {
  const subject = subjects[purpose];
  const what = purpose === 'confirm' ? 'confirm your email address' : 'reset your password';
  const text = `Your RoomPay code is ${code}. Use it to ${what}. It works for 15 minutes.\n\nIf you didn’t ask for this, you can ignore this email.`;
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;color:#111">
<p>Your RoomPay code is</p><p style="font-size:28px;font-weight:bold;letter-spacing:6px">${code}</p>
<p>Use it to ${what}. It works for 15 minutes.</p><p style="color:#666">If you didn’t ask for this, you can ignore this email.</p></div>`;

  if (env.EMAIL_PROVIDER === 'console') {
    if (!devTools) throw new Error('EMAIL_PROVIDER=console is not allowed in production');
    lastCodes.set(`${purpose}:${to}`, code);
    logger.info({ purpose }, 'email code created (console mode: not sent)');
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
    logger.error({ status: res.status, provider: env.EMAIL_PROVIDER }, 'email not sent');
    throw new Error('Email service refused the message');
  }
}

/** "RoomPay <hello@x.com>" → { name, email }. */
function parseFrom(from: string) {
  const m = /^(.*)<(.+)>$/.exec(from.trim());
  return m ? { name: m[1].trim() || 'RoomPay', email: m[2].trim() } : { name: 'RoomPay', email: from.trim() };
}
