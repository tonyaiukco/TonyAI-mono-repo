# CI test feedback

## Build prerequisites

The CI build job runs `pnpm exec turbo run build --filter=@tonyai/db...` before lint. The database package depends on shared types. This command builds shared types, then generates the Prisma client. Typecheck and the full build reuse eligible task outputs from the same job.

The migration-diff job installs the database workspace and its dependencies with `pnpm --filter @tonyai/db... install --frozen-lockfile`. On two fresh copies of `14eb987d` on macOS arm64, Node 22.23.5, using the same local pnpm store, a full frozen install took 7.82 s and the filtered install took 3.81 s. The filtered workspace resolved both Prisma CLI and client at 6.19.3. Migration replay and the raw-index guard execute against the disposable PostgreSQL service in CI.

## Cross-run cache evaluation

Keep Turbo artifacts local to the job. No branch, fork, or remote service publishes Turbo artifacts for main to restore. In a disposable copy at `14eb987d`, a repeated prerequisite build hit both local task entries. Independent edits to the Prisma schema and shared source changed their respective build keys. A change to the public API base URL also changed the web build key.

The database test suite reads the specification v2.1 document outside the package. A test checks its specification identifier. Replacing that identifier in the disposable copy left the database test key unchanged (`f62403e0c6adac5a` both times). Reusing that result across runs could mask a failing source check. The workflow therefore keeps cross-run Turbo caching disabled.
