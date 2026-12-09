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
  await app.listen(config.PORT, config.HOST);
  new Logger('Bootstrap').log(`SAADAWY API listening on :${config.PORT} (${config.NODE_ENV})`);
}

void bootstrap();
