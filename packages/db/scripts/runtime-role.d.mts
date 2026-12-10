// Types for runtime-role.mjs, imported by the API's integration harness.
type Query = (sql: string) => Promise<Record<string, unknown>[]>;
export declare const RUNTIME_ROLE: 'tonyai_runtime';
export declare const FACTOR_LOADER_ROLE: 'tonyai_factor_loader';
export declare function randomRuntimePassword(): string;
export declare function scramVerifier(password: string, salt?: Buffer, iterations?: number): string;
export declare function isLoopbackUrl(url: string): boolean;
export declare function urlUser(url: string): string;
export declare function runtimeUrlFrom(ownerUrl: string, password: string): string;
export declare function factorLoaderUrlFrom(ownerUrl: string, password: string): string;
export declare const RUNTIME_TABLE_PRIVILEGES: Readonly<Record<string, readonly string[]>>;
export declare const RUNTIME_COLUMN_INSERTS: Readonly<Record<string, readonly string[]>>;
export declare const RUNTIME_COLUMN_UPDATES: Readonly<Record<string, readonly string[]>>;
export declare const RUNTIME_CATALOGUE_READERS: readonly string[];
export declare const FACTOR_LOADER_TABLE_PRIVILEGES: Readonly<Record<string, readonly string[]>>;
export declare const FACTOR_LOADER_COLUMN_UPDATES: Readonly<Record<string, readonly string[]>>;
export declare function checkRuntimeRole(query: Query): Promise<string[]>;
export declare function checkFactorLoaderRole(query: Query): Promise<string[]>;
export declare function checkStaffDeletionRole(query: Query): Promise<string[]>;
export declare function checkLibraryWriters(query: Query): Promise<string[]>;
export declare function runtimeRoleExposures(query: Query): Promise<string[]>;
export declare function factorLoaderExposures(query: Query): Promise<string[]>;
export declare function checkTenantInvariants(query: Query): Promise<string[]>;
export interface IntegrityTrigger {
  table: string;
  trigger: string;
  fn: string;
  type: number;
  definer?: boolean;
  deferred?: boolean;
  /** Narrowed by design to UPDATE OF exactly these columns (never by WHEN). */
  columns?: readonly string[];
}
export declare const INTEGRITY_TRIGGERS: readonly IntegrityTrigger[];
export declare const INTEGRITY_HELPERS: readonly { fn: string; language: string }[];
export declare const INTEGRITY_CHECKS: readonly (readonly [table: string, name: string, definitionMd5: string])[];
export declare const RECORD_FOREIGN_KEYS: readonly (readonly [name: string, definitionMd5: string])[];
export declare function expectedTriggerFunctionBodies(dir?: string): Map<string, string>;
export declare function checkTableLevelGrants(query: Query): Promise<string[]>;
export declare const FUNCTION_SEARCH_PATH: string;
export declare function expectedFunctionConfig(): string[];
export declare function checkFunctionSearchPaths(query: Query): Promise<string[]>;
export declare function checkReachableDefiners(
  query: Query,
  reviewed?: Readonly<Record<string, string>>,
): Promise<string[]>;
export declare const REVIEWED_PLATFORM_DEFINERS: Readonly<Record<string, string>>;
export declare function checkFunctionExecutors(
  query: Query,
  clientCallable?: Readonly<Record<string, readonly string[]>>,
): Promise<string[]>;
export declare const CLIENT_CALLABLE_FUNCTIONS: Readonly<Record<string, readonly string[]>>;
export declare function platformDefaultPrivileges(query: Query): Promise<string[]>;
export declare function checkIntegrityTriggers(query: Query, expectedBodies?: Map<string, string>): Promise<string[]>;
export declare function factorLibraryReport(query: Query): Promise<{ problems: string[]; notices: string[]; skipped: string[] }>;
export declare function checkAll(query: Query): Promise<{
  problems: string[];
  exposures: string[];
  platformDefaults: string[];
  library: { problems: string[]; notices: string[]; skipped: string[] };
}>;
export declare function provisionLocalRuntimeLogin(
  client: { $executeRawUnsafe(sql: string): Promise<unknown> },
  ownerUrl: string,
  password: string,
): Promise<void>;
export declare function provisionLocalFactorLoaderLogin(
  client: { $executeRawUnsafe(sql: string): Promise<unknown> },
  ownerUrl: string,
  password: string,
): Promise<void>;
