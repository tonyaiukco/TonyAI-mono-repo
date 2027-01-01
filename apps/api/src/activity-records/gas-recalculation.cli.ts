import 'reflect-metadata';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AuditService } from '../audit/audit.service';
import { CalculationsService } from '../calculations/calculations.service';
import { FACTOR_POLICY, bootFactorPolicy } from '../calculations/factor-policy';
import { ENABLED_CAPABILITIES, bootEnabledCapabilities } from '../common/release-capabilities';
import { isLocalDatabase } from '../factor-releases/factor-release.cli';
import { PrismaService } from '../prisma/prisma.service';
import {
  GasRecalculationRefused,
  GasRecalculationService,
  manifestOf,
  parseManifest,
  type GasRecalculationManifest,
} from './gas-recalculation.service';

/**
 * The one-time correction of approved 2026 Türkiye natural gas records
 * (docs/development/commands.md; infra/runbooks/18-gas-recalculation.md).
 *
 *   list      [--manifest-out=<file>] [--names-out=<file>]
 *   dry run   --manifest=<file> --expected-count=<n>
 *   write     the same, with --apply --operator=<role> [--allow-remote=<host>]
 *
 * The write connects with DIRECT_URL, the database owner's login. The list and
 * the dry run only read, and use DATABASE_URL when it is set. One JSON report
 * on stdout, without company names. Exit 0 when done, 2 on a refusal.
 */
export interface Options {
  manifest: string | null;
  expectedCount: number | null;
  apply: boolean;
  operator: string | null;
  allowRemote: string | null;
  manifestOut: string | null;
  namesOut: string | null;
}

export class UsageError extends Error {}
type Sink = Pick<NodeJS.WriteStream, 'write'>;

const VALUES = ['manifest', 'expected-count', 'operator', 'allow-remote', 'manifest-out', 'names-out'] as const;

export function parseArgs(argv: readonly string[]): Options {
  const given = new Map<string, string>();
  for (const flag of argv) {
    const [, name, value] = /^--([a-z-]+)(?:=(.+))?$/s.exec(flag) ?? [];
    const known = name === 'apply' ? value === undefined : (VALUES as readonly string[]).includes(name ?? '') && value !== undefined;
    if (!name || !known) throw new UsageError(`Expected --apply or --<name>=<value> with ${VALUES.join(', ')}.`);
    if (given.has(name)) throw new UsageError(`--${name} may only be passed once.`);
    given.set(name, value ?? '');
  }
  const text = (name: (typeof VALUES)[number]) => given.get(name) ?? null;
  const count = text('expected-count');
  const options: Options = {
    manifest: text('manifest'),
    expectedCount: count !== null && /^\d{1,9}$/.test(count) ? Number(count) : null,
    apply: given.has('apply'),
    operator: text('operator'),
    allowRemote: text('allow-remote'),
    manifestOut: text('manifest-out'),
    namesOut: text('names-out'),
  };
  if (count !== null && options.expectedCount === null) throw new UsageError('--expected-count must be a whole number.');
  if ((options.manifest === null) !== (options.expectedCount === null)) {
    throw new UsageError('--manifest and --expected-count go together.');
  }
  if (options.manifest !== null && (options.manifestOut !== null || options.namesOut !== null)) {
    throw new UsageError('--manifest-out and --names-out belong to the list.');
  }
  if (options.apply && (options.manifest === null || options.operator === null)) {
    throw new UsageError('--apply needs --manifest, --expected-count and --operator.');
  }
  if (!options.apply && (options.operator !== null || options.allowRemote !== null)) {
    throw new UsageError('--operator and --allow-remote belong to --apply.');
  }
  return options;
}

/** The connection this command may use: the owner's for the write, the reader's otherwise. */
export function databaseFor(options: Options, env: Readonly<Record<string, string | undefined>>): string {
  const url = options.apply ? env.DIRECT_URL : (env.DATABASE_URL ?? env.DIRECT_URL);
  if (!url) throw new UsageError(options.apply ? 'DIRECT_URL (the owner login) is required to write.' : 'DATABASE_URL or DIRECT_URL is required.');
  if (options.apply && !isLocalDatabase(url)) {
    let host: string | null = null;
    try {
      const parsed = new URL(url);
      // Prisma honours `?host=` over the URL's own host: such a URL names none.
      host = parsed.searchParams.has('host') ? null : parsed.hostname;
    } catch {
      // Named as unreadable below, never quoted: it holds a password.
    }
    if (host === null || options.allowRemote !== host) {
      throw new UsageError('Off a loopback database --apply needs --allow-remote=<host>, naming the host of DIRECT_URL.');
    }
  }
  return url;
}

export type Work = Pick<GasRecalculationService, 'listWithNames' | 'run'>;

export async function execute(service: Work, options: Options, manifest: GasRecalculationManifest | null): Promise<unknown> {
  if (manifest !== null) {
    return service.run(manifest, options.expectedCount!, options.apply ? { apply: true, operator: options.operator! } : { apply: false });
  }
  // Never over an existing file: an approved list is evidence. Both are looked at first, so neither is written alone.
  const paths = [options.manifestOut, options.namesOut].filter((path) => path !== null).map((path) => resolve(path));
  if (new Set(paths).size < paths.length || paths.some((path) => existsSync(path) || !existsSync(dirname(path)))) {
    throw new UsageError('--manifest-out and --names-out must name two new files in existing folders.');
  }
  const { list, csv } = await service.listWithNames();
  const flags = { flag: 'wx', mode: 0o600 } as const;
  if (options.manifestOut !== null) writeFileSync(options.manifestOut, `${JSON.stringify(manifestOf(list), null, 2)}\n`, flags);
  if (options.namesOut !== null) writeFileSync(options.namesOut, csv, flags);
  return { mode: 'list', ...list };
}

/** Only database-backed providers: the API's own context starts the storage sweeper. */
async function withService(url: string, work: (service: GasRecalculationService) => Promise<unknown>): Promise<unknown> {
  @Module({
    providers: [
      { provide: PrismaService, useFactory: () => new PrismaService({ datasourceUrl: url }) },
      AuditService,
      CalculationsService,
      { provide: FACTOR_POLICY, useFactory: bootFactorPolicy },
      { provide: ENABLED_CAPABILITIES, useFactory: bootEnabledCapabilities },
      GasRecalculationService,
    ],
  })
  class GasRecalculationModule {}
  const context = await NestFactory.createApplicationContext(GasRecalculationModule, { logger: false, abortOnError: false });
  try {
    return await work(context.get(GasRecalculationService));
  } finally {
    await context.close();
  }
}

function readManifest(path: string | null): GasRecalculationManifest | null {
  if (path === null) return null;
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new UsageError('The file of --manifest cannot be read.');
  }
  const manifest = parseManifest(text);
  if (manifest === null) throw new UsageError('The file of --manifest is not one this command wrote.');
  return manifest;
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  out: Sink = process.stdout,
  err: Sink = process.stderr,
  run: typeof withService = withService,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<number> {
  try {
    const options = parseArgs(argv);
    const manifest = readManifest(options.manifest);
    const report = await run(databaseFor(options, env), (service) => execute(service, options, manifest));
    out.write(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  } catch (error) {
    if (error instanceof GasRecalculationRefused) {
      out.write(`${JSON.stringify({ mode: 'refused', problems: error.problems }, null, 2)}\n`);
    } else if (error instanceof UsageError) {
      err.write(`${error.message}\n`);
    } else {
      // A connection or database error may hold a credential or a customer's data.
      const code = (error as { code?: unknown } | null)?.code;
      const named = typeof code === 'string' && /^[A-Z0-9]{4,6}$/.test(code) ? ` (${code})` : '';
      // An answer can be lost after the commit, so this never claims a rollback.
      err.write(`The recalculation failed${named}. A run writes everything or nothing: a dry run of the same file shows which.\n`);
    }
    return 2;
  }
}

if (require.main === module) {
  void main().then((code) => {
    process.exitCode = code;
  });
}
