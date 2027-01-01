import { installRuntimeShutdown } from './common/runtime-shutdown';
import 'reflect-metadata';
import { initSentry } from './observability/sentry';
import { exitOnBootFailure } from './observability/boot-failure';
import { assertAuthConfig } from './auth/token-verifier';
import { bootFactorPolicy } from './calculations/factor-policy';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { JsonLogger } from './observability/json-logger';
import { configureApp } from './app-setup';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { bootEnabledCapabilities } from './common/release-capabilities';
import { configurePool, readRuntimeConfig } from './common/runtime-config';
import { RuntimeLimits } from './common/runtime-limits';
import { REGISTRATION_CONFIG, type RegistrationConfig } from './users/registration-config';
import { readEvidenceAssistantConfig } from './evidence-assistant/evidence-assistant-config';
import { READER_VERSION } from './evidence-assistant/invoice-layout';
import { READER_LIMITS } from './evidence-assistant/reader-limits';

async function bootstrap() {
  // Sentry first, before Nest builds the app — a no-op unless SENTRY_DSN is
  // set (and @sentry/nestjs is only loaded then; see observability/sentry.ts).
  await initSentry();
  // Refuse to start on an auth misconfiguration instead of 401-ing every
  // request with an indistinguishable "invalid token".
  assertAuthConfig();
  // Likewise on a placeholder-factor flag set where it must not be (K3): read
  // once, here, before any module can price a record.
  const factorPolicy = bootFactorPolicy();
  // And on a capability this release does not know: it could not honour it.
  const capabilities = bootEnabledCapabilities();
  // And on a registration code of the wrong shape, or registration enabled
  // over a placeholder KVKK notice the environment has not allowed.

  // And on an evidence assistant switch or tolerance of the wrong shape (D8).
  const evidenceAssistant = readEvidenceAssistantConfig();
  const runtime = readRuntimeConfig();
  configurePool(runtime);
  const logger = new JsonLogger();
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { logger });
  const registration = app.get<RegistrationConfig | null>(REGISTRATION_CONFIG);
  // Prefix, validation, structured request logging and error reporting; every
  // error body carries a code (LP3-01).
  configureApp(app, logger, { runtimeLimits: app.get(RuntimeLimits) });

  installRuntimeShutdown(app, app.get(RuntimeLimits));

  const port = Number(process.env.PORT ?? 3001);
  await app.listen(port);
  logger.event('info', 'api_started', {
    port,
    prefix: '/api/v1',
    sentry: Boolean(process.env.SENTRY_DSN),
  });
  // Stated at every boot: whether this environment creates organisations
  // from its public form, and over which notice.
  logger.event('info', 'registration_policy', {
    enabled: registration !== null,
    consentVersion: registration?.consentVersion ?? null,
    consentIsPlaceholder: registration?.consentIsPlaceholder ?? null,
  });
  // Stated at every boot: whether fuel invoices are read and compared, at what
  // tolerance, by which reader and within which limits (inc29, D8).
  logger.event('info', 'evidence_assistant_policy', {
    enabled: evidenceAssistant.enabled,
    tolerancePercent: evidenceAssistant.tolerancePercent,
    readerVersion: READER_VERSION,
    limits: READER_LIMITS,
  });
  // Stated at every boot: what this environment has enabled, read back after a deploy.
  logger.event('info', 'enabled_capabilities', { capabilities: [...capabilities] });
  // Stated at every boot, so "placeholders are off here" is a log line an
  // operator can point at rather than an absence of evidence (LP3-03, K3).
  logger.event('info', 'factor_policy', {
    allowPlaceholderFactors: factorPolicy.allowPlaceholders,
    calculatesFrom: factorPolicy.allowPlaceholders
      ? 'authoritative, placeholder and fixture releases'
      : 'authoritative releases only',
  });
}

void bootstrap().catch(exitOnBootFailure);
