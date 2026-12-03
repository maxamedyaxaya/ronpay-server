import pino from 'pino';

/** Never log tokens, passwords, PINs or full account numbers (CLAUDE.md §6). */
export const logger = pino({
  level: process.env.LOG_LEVEL ?? (process.env.NODE_ENV === 'test' ? 'silent' : 'info'),
  redact: {
    paths: ['req.headers.authorization', 'req.headers.cookie', '*.password', '*.pin', '*.newPin', '*.currentPin', '*.token', '*.refreshToken', '*.code', '*.number', '*.payerAccount'],
    censor: '[hidden]',
  },
});
