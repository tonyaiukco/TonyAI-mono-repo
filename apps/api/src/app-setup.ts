import type { INestApplication } from '@nestjs/common';
import { ScopeStandsInterceptor } from './auth/scope-stands.interceptor';
import { CodedValidationPipe, GLOBAL_VALIDATION_OPTIONS } from './common/coded-validation.pipe';
import { HttpExceptionFilter } from './observability/http-exception.filter';
import type { JsonLogger } from './observability/json-logger';
import { LoggingInterceptor } from './observability/logging.interceptor';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { RuntimeLimits } from './common/runtime-limits';
import type { Response } from 'express';
import { configureRuntimeHttp, setSecurityHeaders, type BearerCheck } from './common/runtime-http';

/**
 * Everything that decides what a request and its error look like: the
 * prefix, the validating pipe and the exception filter (LP3-01's error
 * bodies). `main.ts` and the integration suite both call it, so the bodies
 * `tenant-isolation.int.spec.ts` compares are the ones the deployed API sends.
 */
export function configureApp(
  app: INestApplication,
  logger: JsonLogger,
  options: { requestLogging?: boolean; runtimeLimits?: RuntimeLimits; verifyBearer?: BearerCheck } = {},
): void {
  // Before CORS, which ends a preflight itself: every answer carries them.
  app.use((_req: unknown, res: Response, next: () => void) => {
    setSecurityHeaders(res);
    next();
  });
  app.enableCors({
    origin: (process.env.WEB_ORIGIN ?? 'http://localhost:3000').split(','),
    credentials: true,
    exposedHeaders: ['Content-Disposition', 'x-request-id', 'Retry-After'],
  });
  configureRuntimeHttp(app as NestExpressApplication, options.runtimeLimits ?? new RuntimeLimits(), options.verifyBearer);
  app.setGlobalPrefix('api/v1');
  app.useGlobalPipes(new CodedValidationPipe(GLOBAL_VALIDATION_OPTIONS));
  if (options.requestLogging ?? true) app.useGlobalInterceptors(new LoggingInterceptor(logger));
  // Innermost: within the request's capacity permit, and before its log line.
  app.useGlobalInterceptors(app.get(ScopeStandsInterceptor));
  app.useGlobalFilters(new HttpExceptionFilter(logger));
}
