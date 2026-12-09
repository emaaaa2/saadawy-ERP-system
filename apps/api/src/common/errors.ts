import { randomUUID } from 'node:crypto';
import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NestMiddleware,
} from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

/** Business error with a stable machine code (see API_DOCUMENTATION.md §1). */
export class AppError extends HttpException {
  constructor(
    public readonly code: string,
    message: string,
    status: HttpStatus,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message, status);
  }
}

const STATUS_CODES: Record<number, string> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  422: 'VALIDATION_FAILED',
  429: 'RATE_LIMITED',
};

@Injectable()
export class RequestIdMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction) {
    const incoming = req.header('x-request-id');
    const id = incoming && /^[\w-]{8,64}$/.test(incoming) ? incoming : randomUUID();
    (req as Request & { requestId: string }).requestId = id;
    res.setHeader('X-Request-Id', id);
    next();
  }
}

/** Prisma: no connection free in time (P2024) or a transaction could not start in time (P2028). */
function isBusy(e: unknown) {
  const code = (e as { code?: unknown })?.code;
  return code === 'P2024' || code === 'P2028';
}

/** The database connection was lost (restart, network, admin) — nothing half-written: retry is safe. */
function isDbDown(e: unknown) {
  const code = (e as { code?: unknown })?.code;
  if (code === 'P1001' || code === 'P1002' || code === 'P1017') return true;
  const m = e instanceof Error ? e.message : '';
  return /57P01|57P02|57P03|Server has closed the connection|Can't reach database server|Connection terminated/i.test(m);
}

/** Uniform error body: { error: { code, message, details }, requestId }. Internal errors never leak stack traces. */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Errors');

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<Request & { requestId?: string }>();
    const res = ctx.getResponse<Response>();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let code = 'INTERNAL_ERROR';
    let message = 'حدث خطأ غير متوقع';
    let details: Record<string, unknown> | undefined;

    if (exception instanceof AppError) {
      status = exception.getStatus();
      code = exception.code;
      message = exception.message;
      details = exception.details;
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      code = STATUS_CODES[status] ?? 'HTTP_ERROR';
      message = exception.message;
    } else if (isDbDown(exception)) {
      status = HttpStatus.SERVICE_UNAVAILABLE;
      code = 'DB_UNAVAILABLE';
      message = 'الاتصال بقاعدة البيانات اتقطع لحظيًا — حاول تاني';
      res.setHeader('Retry-After', '2');
      this.logger.warn(`[${req.requestId}] ${req.method} ${req.url} database connection lost`);
    } else if (isBusy(exception)) {
      // Every database connection is taken (a burst of requests): nothing was written, the client may retry
      // (the POS retries a sale with the same idempotency key, so it can never be recorded twice).
      status = HttpStatus.SERVICE_UNAVAILABLE;
      code = 'SERVER_BUSY';
      message = 'الخادم مشغول لحظيًا — حاول تاني';
      res.setHeader('Retry-After', '1');
      this.logger.warn(`[${req.requestId}] ${req.method} ${req.url} busy: ${(exception as Error).message.split('\n').pop()}`);
    } else {
      this.logger.error(`[${req.requestId}] ${req.method} ${req.url}`, exception instanceof Error ? exception.stack : String(exception));
    }

    res.status(status).json({ error: { code, message, ...(details ? { details } : {}) }, requestId: req.requestId });
  }
}
