import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { defineConfig, type Plugin } from 'vitest/config';
import {
  FACTOR_LOADER_ROLE,
  RUNTIME_ROLE,
  factorLoaderUrlFrom,
  isLoopbackUrl,
  randomRuntimePassword,
  runtimeUrlFrom,
  urlUser,
} from '../../packages/db/scripts/runtime-role.mjs';

// PostgreSQL integration tests (LP0-03). They run against a real database with
// the repository's migrations applied — the local Supabase stack, or in CI the
// `supabase-stack` composite action — and never as part of `pnpm test`.
//
// Local runs read DATABASE_URL / DIRECT_URL from `apps/api/.env`, which
// `pnpm setup` writes; values already in the environment (CI) win.
const apiEnv = resolve(__dirname, '.env');
if (!process.env.DATABASE_URL && existsSync(apiEnv)) process.loadEnvFile(apiEnv);

// Two connections, as in a deployed environment (LP1-03): the services under
// test run as the least-privileged runtime role, so every spec proves the
// runtime's grants suffice; fixtures and cleanup — which create organisations
// and profiles and delete synthetic audit rows — run as the owner. The owner is
// DIRECT_URL (local), or DATABASE_URL where both name it (CI's supabase-stack);
// the runtime URL is then derived from it with a password generated for this
// run, which the global setup gives the role (INT_PROVISION_RUNTIME_LOGIN).
const databaseUrl = process.env.DATABASE_URL ?? '';
const ownerUrl = process.env.DIRECT_URL || databaseUrl;
const runtimeGiven = Boolean(databaseUrl) && urlUser(databaseUrl) === RUNTIME_ROLE;
process.env.INT_OWNER_DATABASE_URL = ownerUrl;
process.env.INT_RUNTIME_DATABASE_URL = runtimeGiven
  ? databaseUrl
  : ownerUrl
    ? runtimeUrlFrom(ownerUrl, randomRuntimePassword())
    : '';
process.env.INT_PROVISION_RUNTIME_LOGIN = runtimeGiven ? '' : '1';
// The factor loader's login (LP4-02), the same way: FACTOR_LOADER_DATABASE_URL
// when it names the role (a developer's own, kept), else derived from the
// owner with a password for this run (INT_PROVISION_FACTOR_LOADER_LOGIN).
const loaderUrl = process.env.FACTOR_LOADER_DATABASE_URL ?? '';
const loaderGiven = Boolean(loaderUrl) && urlUser(loaderUrl) === FACTOR_LOADER_ROLE;
process.env.INT_FACTOR_LOADER_DATABASE_URL = loaderGiven
  ? loaderUrl
  : ownerUrl
    ? factorLoaderUrlFrom(ownerUrl, randomRuntimePassword())
    : '';
process.env.INT_PROVISION_FACTOR_LOADER_LOGIN = loaderGiven ? '' : '1';
if (![process.env.INT_OWNER_DATABASE_URL, process.env.INT_RUNTIME_DATABASE_URL, process.env.INT_FACTOR_LOADER_DATABASE_URL].every(isLoopbackUrl)) {
  throw new Error('Upgrade rehearsals require local owner, runtime and factor-loader database connections.');
}
// The disposable database holds the seed's
// placeholder factor library, so the application the suite boots calculates
// from placeholders, as the local API does (LP3-03, K3). Specs proving the
// refusal construct their own policy.
process.env.ALLOW_PLACEHOLDER_FACTORS = 'true';

// esbuild — Vitest's TypeScript transform — cannot emit decorator metadata,
// so Nest's dependency injection finds no constructor types and injects
// nothing. `tenant-isolation.int.spec.ts` boots the real application, so the
// API's own sources are compiled here with TypeScript itself, under the
// project's tsconfig, as `nest build` compiles them.
const { config: tsconfig } = ts.readConfigFile(resolve(__dirname, 'tsconfig.json'), ts.sys.readFile);
const compilerOptions = ts.convertCompilerOptionsFromJson(
  {
    ...tsconfig.compilerOptions,
    module: 'ESNext',
    sourceMap: true,
    inlineSources: true,
    declaration: false,
    incremental: false,
    // Without these the map's sources resolve against outDir/baseUrl and stack
    // traces name `src/src/…` paths that do not exist.
    outDir: undefined,
    baseUrl: undefined,
  },
  __dirname,
).options;
const API_SOURCES = resolve(__dirname, 'src');
const nestDecoratorMetadata: Plugin = {
  name: 'nest-decorator-metadata',
  enforce: 'pre',
  transform(code, id) {
    if (!id.startsWith(API_SOURCES) || !id.endsWith('.ts')) return null;
    const out = ts.transpileModule(code, { compilerOptions, fileName: id });
    return { code: out.outputText, map: out.sourceMapText };
  },
};

export default defineConfig({
  plugins: [nestDecoratorMetadata],
  test: {
    environment: 'node',
    globals: true,
    include: ["test/upgrade/**/*.fixture.ts"],

    // One database, so one file at a time: interleaving tests count lock
    // waits across the whole database and must not see another file's.
    fileParallelism: false,
    testTimeout: 300_000,
    hookTimeout: 300_000,
  },
});
