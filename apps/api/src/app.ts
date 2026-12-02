import {
  INestApplication,
  Injectable,
  MiddlewareConsumer,
  Module,
  NestModule,
  OnApplicationBootstrap,
} from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { AuditController } from './audit/audit.controller';
import { AuditService } from './audit/audit.service';
import { AuthController } from './auth/auth.controller';
import { AuthGuard } from './auth/auth.guard';
import { AuthService } from './auth/auth.service';
import { SessionService } from './auth/session.service';
import { SetupController } from './auth/setup.controller';
import { Public } from './auth/decorators';
import { AllExceptionsFilter, RequestIdMiddleware } from './common/errors';
import { env } from './config/env';
import { PrismaModule, PrismaService } from './prisma/prisma.service';
import { seedSystemData } from './system/seed';
import { SystemController } from './system/system.controller';
import { RolesController } from './users/roles.controller';
import { SessionsController, UsersController } from './users/users.controller';
import { UsersService } from './users/users.service';
import { BarcodesController, ProductsController, TaxonomyController, VariantsController } from './catalog/catalog.controller';
import { ProductFilesController } from './catalog/files.controller';
import { ImportExportService } from './catalog/import-export.service';
import { ProductsService } from './catalog/products.service';
import { InventoryController, StocktakesController } from './inventory/inventory.controller';
import { InventoryService } from './inventory/inventory.service';
import { StocktakeService } from './inventory/stocktake.service';
import { SettingsController, SettingsService } from './settings/settings.service';

// Health stays reachable without a session (status bar, service watchdog).
Public()(SystemController);

@Injectable()
class SystemSeeder implements OnApplicationBootstrap {
  constructor(private readonly prisma: PrismaService) {}
  async onApplicationBootstrap() {
    await seedSystemData(this.prisma);
  }
}

@Module({
  imports: [PrismaModule],
  controllers: [
    SystemController,
    SetupController,
    AuthController,
    UsersController,
    SessionsController,
    RolesController,
    AuditController,
    SettingsController,
    TaxonomyController,
    ProductFilesController,
    ProductsController,
    VariantsController,
    BarcodesController,
    InventoryController,
    StocktakesController,
  ],
  providers: [
    SystemSeeder,
    AuditService,
    SessionService,
    AuthService,
    UsersService,
    SettingsService,
    ProductsService,
    ImportExportService,
    InventoryService,
    StocktakeService,
    { provide: APP_GUARD, useClass: AuthGuard },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(RequestIdMiddleware).forRoutes('{*path}');
  }
}

/** Shared by main.ts and the tests, so tests exercise the real HTTP pipeline. */
export function configureApp(app: INestApplication) {
  // Caddy (same machine) terminates HTTPS; trust it for the client IP used by login throttling.
  (app.getHttpAdapter().getInstance() as { set: (k: string, v: unknown) => void }).set('trust proxy', 'loopback');
  app.setGlobalPrefix('api/v1');
  app.use(helmet());
  app.use(cookieParser());
  app.enableCors({ origin: env().APP_URL, credentials: true });
  app.useGlobalFilters(new AllExceptionsFilter());
  app.enableShutdownHooks();
  return app;
}
