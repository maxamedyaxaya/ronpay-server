import { createApp } from './app.ts';
import { env } from './lib/env.ts';
import { logger } from './lib/logger.ts';

createApp().listen(env.PORT, () => {
  logger.info(`RoomPay API listening on port ${env.PORT}`);
  // Live without an email service, nobody receives email codes (confirm email, reset password).
  if (env.NODE_ENV === 'production' && env.EMAIL_PROVIDER === 'console') {
    logger.warn('EMAIL_PROVIDER is "console": email codes are NOT sent. Set up Brevo (see .env.example).');
  }
});
