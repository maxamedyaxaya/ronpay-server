import { createApp } from './app.ts';
import { env } from './lib/env.ts';
import { logger } from './lib/logger.ts';

createApp().listen(env.PORT, () => logger.info(`RoomPay API on http://localhost:${env.PORT}`));
