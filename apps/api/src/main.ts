import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule, configureApp } from './app';
import { env } from './config/env';

async function bootstrap() {
  const config = env();
  process.env.TZ = config.TZ;
  const app = configureApp(await NestFactory.create(AppModule, { bufferLogs: false }));
  // 0.0.0.0: reachable from cashier devices on the LAN (Caddy terminates HTTPS in production).
  await app.listen(config.PORT, '0.0.0.0');
  new Logger('Bootstrap').log(`SAADAWY API listening on :${config.PORT} (${config.NODE_ENV})`);
}

void bootstrap();
