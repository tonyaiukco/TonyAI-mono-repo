# Test feedback measurements

## Baseline

On 2026-12-02, before the baseline measurement, the orchestrator aligned the eight local seed user passwords with the CI seed default. The measurement uses the default with `TONYAI_TEST_PASSWORD` unset.

At `14eb987d`, Playwright discovery under Node 22.23.5 listed 360 cases in 64 files for the serial Chromium project. Vitest listed 181 API, 84 web, 9 database and 18 shared-types unit test files. The API integration configuration is a separate gate.

On the owner's macOS machine, after a frozen install in a fresh worktree, `pnpm --filter @tonyai/web exec vitest run lib/report-coverage-view.spec.ts` passed all 11 tests in 2.41 s wall time on the first invocation and 0.69 s on the immediate repeat. Vitest attributed 4 ms and 3 ms respectively to test execution.

### Hosted reference runs

Wall time spans the first job start through the last job completion. Runner minutes sum elapsed time across jobs before billing adjustments. The runs cover different revisions.

| Run | SHA | Workflow | Job wall time | Runner minutes |
| --- | --- | --- | ---: | ---: |
| 45012482422 | 26db565b | E2E | 14m52s | 14.87 |
| 46419648625 | eb20a2b6 | E2E | 21m41s | 21.68 |
| 46758345186 | b8adacbf | E2E | 27m29s | 27.48 |
| 46772450977 | df2432b0 | CI | 8m06s | 16.38 |
| 46772451157 | df2432b0 | Integration | 7m54s | 7.90 |
| 46854270447 | 14eb987d | CI | 4m34s | 14.60 |

In E2E run 46758345186 the Supabase step took 1m53s, Chromium installation took 23s, the E2E step took 24m26s and post-write RLS probes took 9s. The E2E step includes server preparation, hooks, test execution and teardown.

### Full local baseline

On the prepared local Supabase stack, the full command used a single worker, fresh API and production web processes, zero retries, a timing-only reporter and tracing disabled. Build caches were present. All 360 listed IDs appeared exactly once. Of those, 359 passed and one was skipped because the evidence assistant was disabled. The independent RLS probe passed after teardown.

| Measured interval | Elapsed |
| --- | ---: |
| Command start to first case start (build, server readiness and global setup) | 29.1 s |
| Before hooks, summed across cases | 259.4 s |
| After hooks, summed across cases | 26.1 s |
| Playwright reported test durations, summed across cases | 650.1 s |
| Last case start plus its reported duration to reporter end | 0.4 s |
| Full command wall time | 15m31s |
| Hosted runner minutes for this local run | 0 |

Playwright's test durations include some fixture and hook time and exclude the four file-level quota waits. The four before-hook intervals containing those waits measured 61.0 s each. The rows are overlapping observations. The last interval also depends on Playwright's duration accounting and is not an isolated measurement of global teardown.

The selected reporting flow ran both files in one invocation at the same SHA. All 13 reporting-context cases and all three report cases passed. This reporter also recorded hook start times, isolating time in the test bodies.

| Selected run | Startup and global setup | Before hooks | Test bodies between hooks | After hooks | Last hook end to reporter end | Wall time | Hosted runner minutes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Reporting context and reports | 25.273 s | 0.910 s | 21.306 s | 0.699 s | 0.221 s | 48 s | 0 |
