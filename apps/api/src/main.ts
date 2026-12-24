import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule, configureApp } from './app';
import { env } from './config/env';

async function bootstrap() {
  const config = env();
  process.env.TZ = config.TZ;
  const app = configureApp(await NestFactory.create(AppModule, { bufferLogs: false }));
  // Development: 0.0.0.0 (reachable from other devices). Master host: 127.0.0.1 behind Caddy, which serves HTTPS.
  // In development the watcher restarts the API on every save; on Windows the old copy can still hold
  // the port for a few seconds, and a crash here would leave no API running. Wait for it instead.
  const tries = config.NODE_ENV === 'production' ? 1 : 40;
  for (let i = 1; ; i++) {
    try {
      await app.listen(config.PORT, config.HOST);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EADDRINUSE' || i >= tries) throw err;
      if (i === 1) new Logger('Bootstrap').warn(`Port ${config.PORT} still busy — waiting for the previous copy to exit…`);
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  new Logger('Bootstrap').log(`SAADAWY API listening on :${config.PORT} (${config.NODE_ENV})`);
}

void bootstrap();
