# Post-pilot design notes

Design constraints already decided for features that wait for G6, cited by the LP7 cards in the [backlog](backlog.md). They bind a design, not a schedule. The former file also held the build history of delivered packages (WP7, WP8, WP13, WP15–WP22); that is in the pull requests and in the tag `planning-file-final` (see [History](../README.md#history)).

## Workflow notification emails (WP9, LP7-05)

- Events: submit, approve, reject, and anomaly alerts. Invitation, password-reset and membership emails already exist and are not part of this.
- Recipients are resolved on the server from profiles, never supplied by the client. Bodies carry the minimum of emission data and personal data.
- Copy comes from the TR/EN mail catalogue. The endpoints that trigger a notification are throttled.
- The provider stores sender data in its chosen geography, but an email may pass through others, so the KVKK transfer question belongs to this card.

## Report sharing (WP10, LP7-02)

- Needs its own table (`report_shares`) with RLS; it is not schema-free.
- **Token:** a random, single-purpose capability token of at least 256 bits, stored hashed, scoped to one generated artefact and one tenant, with expiry and revocation. No personal data, tenant identifier or company name in a URL.
- The unauthenticated fetch is rate-limited and audited, and serves the frozen generated artefact, never a live query run as an anonymous principal.
- **To decide first:** whether the link alone gives access or a sign-in is also required, and whether a shared report covers one company or several.

## Scope 3 (WP11, LP7-01)

- Until it ships, every surface says "Scope 3: not covered", never 0.
- The factor model needs the 15 GHG Protocol Scope 3 categories in its unique key, country-level geography codes (the AIB residual mix is per country), and new units (tonne-km, spend in a currency, mass by disposal route). LP3-03 already delivered gas and fuel dimensions, provenance and sortable releases; check what is left against the schema before designing.
- **To decide first:** the category taxonomy, friendly or canonical keys. Deciding after Scope 3 lands doubles the migration.
- The shared types get an `architect` contract review before they merge.

## Supplier management (WP12, LP7-03)

- A module with Scope 3 supplier ESG scores; depends on Scope 3.

## Analytics (WP14, LP7-04)

- Forecasts and trends are built in the existing API first. A second service is justified only by a concrete need for a Python library.
- If one is built: internal ingress only, called only by the API with data already scoped (it never re-implements tenant authorisation), and its contract is generated, because a Python consumer cannot import `@tonyai/shared-types` and a hand-copied contract is a second source of truth.
