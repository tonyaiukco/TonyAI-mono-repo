import { RuntimeAuthGuard } from './common/runtime-request';
import { Module, RequestMethod, type ExecutionContext } from '@nestjs/common';
import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { AppModule } from './app.module';
import { PdfRenderer } from './common/pdf-renderer';
import { PdfRendererModule } from './common/pdf-renderer.module';
import { CapacityError, RuntimeLimits } from './common/runtime-limits';
import { RuntimeLimitsModule } from './common/runtime-limits.module';
import { UsersModule } from './users/users.module';

// Compile only the production admission provider: no database/auth clients.
describe('AppModule runtime admission', () => {
  it('registers one authentication/admission guard with the runtime policy', () => {
    const providers = Reflect.getMetadata('providers', AppModule);
    // The one RuntimeLimits comes from its exported module (LP4-05 PR C), never
    // a second copy provided at the root beside it.
    expect(providers).not.toContain(RuntimeLimits);
    expect(Reflect.getMetadata('imports', AppModule)).toContain(RuntimeLimitsModule);
    expect(Reflect.getMetadata('exports', RuntimeLimitsModule)).toContain(RuntimeLimits);
    expect(Reflect.getMetadata('imports', UsersModule)).toContain(RuntimeLimitsModule);
    expect(Reflect.getMetadata('providers', UsersModule)).not.toContain(RuntimeLimits);
    const guards = providers.filter((p) => p.provide === APP_GUARD);
    expect(guards).toHaveLength(1);
    expect(guards[0].inject).toContain(RuntimeLimits);
  });
  it('the production factory wraps real authentication and refuses missing bearer tokens', async () => {
    const provider = Reflect.getMetadata('providers', AppModule).find((p) => p.provide === APP_GUARD);
    const limits = new RuntimeLimits();
    try {
      const guard = provider.useFactory(new Reflector(), {}, limits);
      expect(guard).toBeInstanceOf(RuntimeAuthGuard);
      const context = {
        getHandler: () => () => undefined, getClass: () => AppModule,
        switchToHttp: () => ({ getRequest: () => ({ headers: {} }), getResponse: () => ({}) }),
      } as unknown as ExecutionContext;
      await expect(guard.canActivate(context)).rejects.toMatchObject({ status: 401 });
    } finally { limits.onApplicationShutdown(); }
  });
  it('gives every module that imports RuntimeLimitsModule the same instance — the guard\'s and the reset quota\'s', async () => {
    @Module({ imports: [RuntimeLimitsModule], providers: [{ provide: 'consumer', inject: [RuntimeLimits], useFactory: (l: RuntimeLimits) => l }] })
    class Consumer {}
    const app = await Test.createTestingModule({ imports: [RuntimeLimitsModule, Consumer] }).compile();
    try {
      expect(app.get('consumer')).toBe(app.get(RuntimeLimits));
    } finally {
      app.get(RuntimeLimits).onApplicationShutdown();
    }
  });
  it('creates independent counters for separate applications', async () => {
    const first = await Test.createTestingModule({ providers: [RuntimeLimits] }).compile();
    const second = await Test.createTestingModule({ providers: [RuntimeLimits] }).compile();
    try {
      await first.get(RuntimeLimits).quota('same-user', 1);
      await expect(first.get(RuntimeLimits).quota('same-user', 1)).rejects.toBeInstanceOf(CapacityError);
      await expect(second.get(RuntimeLimits).quota('same-user', 1)).resolves.toBeUndefined();
    } finally { await first.close(); await second.close(); }
  });
});

/**
 * One Chromium per replica (LP3-04 PR D): the report exports and the issuances
 * share ONE `PdfRenderer` — its one-render-at-a-time lock and its kill of a
 * stuck browser depend on it. Walks the whole import graph from AppModule, so
 * a second provider anywhere — the class, or `{ provide: PdfRenderer, … }` —
 * fails it (`qa-auditor`'s re-review: a metadata check of two named modules
 * missed both).
 */
describe('AppModule — the one PdfRenderer', () => {
  type Imported = { forwardRef?: () => unknown; module?: unknown; providers?: unknown[]; imports?: unknown[] };
  const providesRenderer = (p: unknown) =>
    p === PdfRenderer || (typeof p === 'object' && p !== null && (p as { provide?: unknown }).provide === PdfRenderer);

  function hostsOf(entry: unknown, seen = new Set<unknown>(), hosts: unknown[] = []): unknown[] {
    const resolved = typeof entry === 'object' && entry !== null && 'forwardRef' in entry ? (entry as Imported).forwardRef!() : entry;
    if (resolved === undefined || resolved === null || resolved instanceof Promise || seen.has(resolved)) return hosts;
    seen.add(resolved);
    const dynamic = typeof resolved === 'object' ? (resolved as Imported) : undefined;
    const cls = dynamic?.module ?? resolved;
    const providers = [...((Reflect.getMetadata('providers', cls as object) as unknown[] | undefined) ?? []), ...(dynamic?.providers ?? [])];
    if (providers.some(providesRenderer)) hosts.push(cls);
    for (const imported of [...((Reflect.getMetadata('imports', cls as object) as unknown[] | undefined) ?? []), ...(dynamic?.imports ?? [])]) {
      hostsOf(imported, seen, hosts);
    }
    return hosts;
  }

  it('is provided by PdfRendererModule alone, anywhere in the graph', () => {
    expect(hostsOf(AppModule)).toEqual([PdfRendererModule]);
  });

  it('would notice a second provider, as a class or by token', () => {
    class Stray {}
    Reflect.defineMetadata('providers', [{ provide: PdfRenderer, useClass: PdfRenderer }], Stray);
    Reflect.defineMetadata('imports', [AppModule], Stray);
    expect(hostsOf(Stray)).toEqual([Stray, PdfRendererModule]);
  });
});

/**
 * The routes the application serves, read from every controller in the import
 * graph (phase3 task 9.8): the provider fuel upload, fuel accounts, the
 * unmatched-row tray and the take-over are retired, and the package lifecycle
 * that replaced them is served.
 */
describe('AppModule — its routes', () => {
  type Imported = { forwardRef?: () => unknown; module?: unknown; controllers?: unknown[]; imports?: unknown[] };
  type Controller = abstract new (...args: never[]) => unknown;

  function controllersOf(entry: unknown, seen = new Set<unknown>(), out = new Set<Controller>()): Set<Controller> {
    const resolved = typeof entry === 'object' && entry !== null && 'forwardRef' in entry ? (entry as Imported).forwardRef!() : entry;
    if (resolved === undefined || resolved === null || resolved instanceof Promise || seen.has(resolved)) return out;
    seen.add(resolved);
    const dynamic = typeof resolved === 'object' ? (resolved as Imported) : undefined;
    const cls = (dynamic?.module ?? resolved) as object;
    for (const c of [...((Reflect.getMetadata('controllers', cls) as Controller[] | undefined) ?? []), ...((dynamic?.controllers ?? []) as Controller[])]) out.add(c);
    for (const imported of [...((Reflect.getMetadata('imports', cls) as unknown[] | undefined) ?? []), ...(dynamic?.imports ?? [])]) {
      controllersOf(imported, seen, out);
    }
    return out;
  }

  const join = (...parts: string[]) => '/' + parts.map((p) => p.replace(/^\/+|\/+$/g, '')).filter(Boolean).join('/');

  function routes(): string[] {
    const out: string[] = [];
    for (const controller of controllersOf(AppModule)) {
      const base = [Reflect.getMetadata(PATH_METADATA, controller) as string | string[] | undefined].flat()[0] ?? '';
      const proto = controller.prototype as Record<string, unknown>;
      for (const name of Object.getOwnPropertyNames(proto)) {
        const handler = proto[name];
        if (name === 'constructor' || typeof handler !== 'function') continue;
        const method = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined;
        const path = Reflect.getMetadata(PATH_METADATA, handler) as string | string[] | undefined;
        if (method === undefined || path === undefined) continue;
        for (const p of [path].flat()) out.push(`${RequestMethod[method]} ${join(base, p)}`);
      }
    }
    return out.sort();
  }

  const RETIRED = [
    'POST /fuel-files/preview', 'POST /fuel-files', 'GET /fuel-files', 'GET /fuel-files/tray', 'GET /fuel-files/:id',
    'GET /fuel-files/:id/withdrawable', 'POST /fuel-files/:id/withdraw-rows', 'POST /fuel-files/:id/take-over',
    'POST /fuel-files/:id/form-batches',
    'GET /fuel-accounts', 'POST /fuel-accounts', 'POST /fuel-accounts/:id/confirm', 'PATCH /fuel-accounts/:id',
  ];

  it('serves no retired route: no provider upload, fuel account, tray or take-over', () => {
    const served = routes();
    expect(served.filter((r) => RETIRED.includes(r))).toEqual([]);
    expect(served.filter((r) => /\/(fuel-files|fuel-accounts)(\/|$)|\/tray$|take-over/.test(r))).toEqual([]);
  });

  it('serves the package lifecycle and the old rows of a batch formed before (phase3 D9)', () => {
    expect(routes()).toEqual(expect.arrayContaining([
      'POST /bulk-uploads', 'POST /bulk-uploads/:id/send', 'POST /bulk-uploads/:id/packages',
      'GET /fuel-batches/:id', 'GET /fuel-batches/:id/rows', 'GET /fuel-batches/:id/package-rows',
      'POST /fuel-batches/:id/submit', 'POST /fuel-batches/:id/approve', 'POST /fuel-batches/:id/reject',
      'POST /fuel-batches/:id/withdraw', 'GET /fuel-batches/:id/evidence-assistant',
    ]));
  });
});
