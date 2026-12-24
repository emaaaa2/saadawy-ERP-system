import {
  INestApplication,
  Injectable,
  Logger,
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
import { FinancialAccountsController } from './finance/cash';
import { ExpensesController, ExpensesService } from './finance/expenses.service';
import { LedgerController, LedgerService } from './finance/ledger.service';
import { TreasuryController, TreasuryService } from './finance/treasury.service';
import { PurchasesController, SuppliersController } from './purchasing/purchasing.controller';
import { PurchasesService } from './purchasing/purchases.service';
import { SuppliersService } from './purchasing/suppliers.service';
import { OverrideController } from './pos/override';
import { PosController } from './pos/pos.controller';
import { ReturnsService } from './pos/returns.service';
import { VouchersController, VouchersService } from './pos/vouchers.service';
import { SalesService } from './pos/sales.service';
import { InvoiceEditService } from './pos/invoice-edit.service';
import { QrLinksController, QrRedirectController, QrService } from './qr/qr.service';
import { ShiftsController, ShiftsService } from './pos/shifts.service';
import { CustomersController, CustomersService } from './customers/customers.service';
import { CarriersService } from './shipping/carriers.service';
import { OrdersService } from './shipping/orders.service';
import { ShippingController } from './shipping/shipping.controller';
import { EmployeesController, EmployeesService } from './hr/employees.service';
import { PayrollController, PayrollService } from './hr/payroll.service';
import { ReportsController, ReportsService } from './reports/reports.service';
import { NotificationScheduler, NotificationsController, NotificationsService } from './notifications/notifications.service';
import { SyncController, SyncScheduler, SyncService } from './sync/sync.service';
import { WebsiteLink } from './sync/website.link';
import { BackupController, BackupScheduler, BackupService } from './backup/backup.service';

// Health stays reachable without a session (status bar, service watchdog).
Public()(SystemController);

@Injectable()
class SystemSeeder implements OnApplicationBootstrap {
  constructor(private readonly prisma: PrismaService) {}
  async onApplicationBootstrap() {
    await seedSystemData(this.prisma);
    // With ctype "C" PostgreSQL does not see Arabic letters as letters: the trigram indexes cannot serve Arabic
    // searches and every product search reads the whole table. The database must be created with a real locale.
    const [db] = await this.prisma.$queryRaw<{ ctype: string }[]>`SELECT datctype AS ctype FROM pg_database WHERE datname = current_database()`;
    if (['C', 'POSIX'].includes(db?.ctype ?? '')) {
      new Logger('Database').warn('LC_CTYPE is "C": Arabic search cannot use its indexes (slow with a large catalogue). Create the database with a real locale — see DEPLOYMENT.md.');
    }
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
    FinancialAccountsController,
    SuppliersController,
    PurchasesController,
    OverrideController,
    ShiftsController,
    PosController,
    VouchersController,
    TreasuryController,
    ExpensesController,
    LedgerController,
    // After PosController: /customers/search and /customers/quick must win over /customers/:id.
    CustomersController,
    ShippingController,
    EmployeesController,
    PayrollController,
    ReportsController,
    NotificationsController,
    SyncController,
    BackupController,
    QrLinksController,
    QrRedirectController,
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
    SuppliersService,
    PurchasesService,
    ShiftsService,
    SalesService,
    InvoiceEditService,
    ReturnsService,
    VouchersService,
    WebsiteLink,
    TreasuryService,
    ExpensesService,
    LedgerService,
    CustomersService,
    OrdersService,
    CarriersService,
    EmployeesService,
    PayrollService,
    ReportsService,
    NotificationsService,
    NotificationScheduler,
    SyncService,
    SyncScheduler,
    BackupService,
    QrService,
    BackupScheduler,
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
