import { INestApplication, MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { AllExceptionsFilter, RequestIdMiddleware } from './common/errors';
import { env } from './config/env';
import { PrismaModule } from './prisma/prisma.service';
import { SystemModule } from './system/system.controller';

@Module({
  imports: [PrismaModule, SystemModule],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(RequestIdMiddleware).forRoutes('{*path}');
  }
}

/** Shared by main.ts and the tests, so tests exercise the real HTTP pipeline. */
export function configureApp(app: INestApplication) {
  app.setGlobalPrefix('api/v1');
  app.use(helmet());
  app.use(cookieParser());
  app.enableCors({ origin: env().APP_URL, credentials: true });
  app.useGlobalFilters(new AllExceptionsFilter());
  app.enableShutdownHooks();
  return app;
}
