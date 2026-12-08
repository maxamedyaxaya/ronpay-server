/**
 * The code emails (confirm email, reset password) in RoomPay's style (CLAUDE.md §7): dark card,
 * logo, a banner, a big title, the code in a box, and how long it works.
 *
 * Built with tables and inline styles, because email apps (Gmail, Outlook) ignore most modern
 * CSS. Images come from the member website (`<SITE_URL>/email/…`, files in web/public/email), as
 * email apps can't show SVG or pictures inside the message. Every image has alt text, so the email
 * still reads well when images are blocked.
 */

export type CodePurpose = 'confirm' | 'reset';

const C = {
  bg: '#070B18',
  surface: '#0E1630',
  border: '#1F2A4A',
  ink: '#EEF2FF',
  muted: '#8E9AC0',
  blue: '#3B82F6',
  gold: '#F5C451',
} as const;
/**
 * Dark backgrounds that stay dark: the colour is also given as a one-colour background image,
 * which phone mail apps (Gmail) don't flip in their dark mode.
 */
const dark = (c: string) => `background-color:${c};background-image:linear-gradient(${c},${c});`;
/**
 * Text that keeps its colour in the Gmail phone app's dark mode, which flips text colours: two
 * blend layers flip it back. Outside Gmail the classes match nothing and change nothing.
 */
const keep = (inner: string) => `<div class="gb-s"><div class="gb-d">${inner}</div></div>`;
const SANS = "'Plus Jakarta Sans',Segoe UI,Roboto,Helvetica,Arial,sans-serif";
const MONO = "'JetBrains Mono',Consolas,'Courier New',monospace";

const COPY = {
  confirm: {
    subject: 'Confirm your RoomPay email',
    banner: 'hero-welcome.jpg',
    bannerAlt: 'Welcome to RoomPay.',
    title: 'Welcome to RoomPay',
    lead: 'Enter this code in the app to confirm your email address.',
    ignore: 'Didn’t sign up for RoomPay? You can ignore this email.',
  },
  reset: {
    subject: 'Your RoomPay password reset code',
    banner: 'hero-reset.jpg',
    bannerAlt: 'Reset your password.',
    title: 'Reset your password',
    lead: 'Enter this code in the app to choose a new password.',
    ignore: 'Didn’t ask to reset your password? You can ignore this email. Your password stays the same.',
  },
} as const;

/** The subject, plain text and HTML for one code email. `assets` is where the images are, e.g. https://site/email. */
export function codeEmail(purpose: CodePurpose, code: string, assets: string, minutes = 15) {
  const t = COPY[purpose];
  const img = (file: string) => `${assets.replace(/\/$/, '')}/${file}`;
  const year = new Date().getFullYear();

  const text = [
    t.title,
    '',
    t.lead,
    '',
    `Your code: ${code}`,
    `This code expires in ${minutes} minutes.`,
    '',
    'Never share this code. RoomPay staff will never ask for it.',
    t.ignore,
  ].join('\n');

  const html = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark">
<title>${t.subject}</title>
<link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;600;800&family=JetBrains+Mono:wght@700&display=swap" rel="stylesheet">
<style>
:root{color-scheme:dark;supported-color-schemes:dark}
u + .body .gb-s{background:#000;mix-blend-mode:screen}
u + .body .gb-d{background:#000;mix-blend-mode:difference}
</style>
</head>
<body class="body" style="margin:0;padding:0;${dark(C.bg)}">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:${C.bg};">Your RoomPay code is ${code}. It expires in ${minutes} minutes.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="${dark(C.bg)}">
<tr><td align="center" style="padding:24px 12px;${dark(C.bg)}">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;${dark(C.surface)}border:1px solid ${C.border};border-radius:24px;overflow:hidden;">
    <tr><td style="padding:22px 24px 18px;">
      <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
        <td><img src="${img('logo.png')}" width="40" height="40" alt="RoomPay" style="display:block;border:0;border-radius:10px;"></td>
        <td style="padding-left:12px;font-family:${SANS};font-size:18px;font-weight:800;color:${C.ink};">${keep('RoomPay')}</td>
      </tr></table>
    </td></tr>
    <tr><td style="padding:0 12px;">
      <img src="${img(t.banner)}" width="536" alt="${t.bannerAlt}" style="display:block;width:100%;max-width:536px;height:auto;border:0;border-radius:18px;background:${C.bg};color:${C.ink};font-family:${SANS};font-size:22px;font-weight:800;text-align:center;">
    </td></tr>
    <tr><td style="padding:30px 32px 8px;font-family:${SANS};">
      <h1 style="margin:0 0 12px;font-size:30px;line-height:36px;font-weight:800;color:${C.ink};">${keep(t.title)}</h1>
      <div style="margin:0;font-size:16px;line-height:24px;color:${C.muted};">${keep(t.lead)}</div>
    </td></tr>
    <tr><td style="padding:22px 32px 6px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
        <td align="center" style="${dark(C.bg)}border:2px solid ${C.blue};border-radius:16px;padding:20px 8px;font-family:${MONO};font-size:36px;line-height:40px;font-weight:700;letter-spacing:12px;color:${C.ink};">${keep(code)}</td>
      </tr></table>
    </td></tr>
    <tr><td style="padding:14px 32px 0;font-family:${SANS};font-size:15px;line-height:22px;color:${C.muted};">
      ${keep(`This code expires in <strong style="color:${C.ink};">${minutes} minutes</strong>.`)}
    </td></tr>
    <tr><td style="padding:22px 32px 0;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
        <td style="${dark('#202432')}border:1px solid #6B5A2E;border-radius:14px;padding:12px 16px;font-family:${SANS};font-size:13px;line-height:20px;color:${C.gold};">
          ${keep('🔒 Never share this code. RoomPay staff will never ask for it.')}
        </td>
      </tr></table>
    </td></tr>
    <tr><td style="padding:20px 32px 28px;font-family:${SANS};font-size:13px;line-height:20px;color:${C.muted};">${keep(t.ignore)}</td></tr>
  </table>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;">
    <tr><td align="center" style="padding:18px 12px 4px;font-family:${SANS};font-size:12px;line-height:18px;color:${C.muted};">
      ${keep(`© ${year} RoomPay<br>You get this email because someone used this address on RoomPay.`)}
    </td></tr>
  </table>
</td></tr>
</table>
</body></html>`;

  return { subject: t.subject, text, html };
}
