# Open questions — WP4 idle sign-out follow-ups

<!-- Moved verbatim from docs/roadmap_docs/project_status_roadmap_phases.md lines 1887–1899 at tag planning-file-final; only relative link targets were recomputed. -->

**WP4 idle sign-out follow-ups (2026-11-25, `uat4-idle-session`, #362's two review rounds; filed per the pre-pilot rule):**

- **No fallback without Web Locks:** on a non-HTTPS, non-localhost origin sign-in throws and the idle expiry hangs.
- **`signOut` has no timeout while it holds the shared lock:** a stalled Auth call blocks sign-in in other tabs.
- **`scroll` counts as activity:** a script scroll produces a trusted event, a future keep-alive risk; the listeners are `passive:false` on wheel, touchstart and scroll.
- **Pre-existing:** the proxy's signed-in redirect branch drops refreshed cookies.
- **A clock stepping backwards** (NTP, a VM resume) makes the stored timestamp look future and signs an active user out at once; a small tolerance would fix it.
- **Blocked localStorage fails closed:** every protected page signs out; the docs should say so.
- **The hosted readback is strictly typed:** the Auth API answering 1.0 or null would fail the reconcile closed.
- **`infra/tests/test_auth_lifecycle_settings.py` imports `infra.tests.…`,** so it fails when run from inside `infra/tests`; `proxy.ts` repeats the `"sb-tonyai-auth"` literal.
- **The e2e minute-59 margin is tight** (about 55 s), and no e2e case covers a missing timestamp apart from a stale one.
- **Unit coverage:** the login page's idle message and the `startInteractiveSession` wrapper on login and confirm are covered only by the nightly e2e.

