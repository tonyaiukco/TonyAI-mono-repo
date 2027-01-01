import enEntry from '../apps/web/messages/en/dataEntry.json';
import trEntry from '../apps/web/messages/tr/dataEntry.json';
import enCategories from '../apps/web/messages/en/categories.json';
import trCategories from '../apps/web/messages/tr/categories.json';
import { CATEGORY_PRESENTATION } from '@tonyai/shared-types';
import { expect, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import {
  CATEGORIES,
  CENTRAL_REPORTER_MEMBERSHIP,
  INTERNAL_FACTOR_PUBLISHERS,
  MEMBERSHIP_HEADER,
  type Category,
  type CompanyRole,
  type InventoryCategory,
  type RecordApprover,
  type UserAccessGrantDTO,
  type UserRole,
  type UserSummaryDTO,
} from '@tonyai/shared-types';
import enCompanySelection from '../apps/web/messages/en/companySelection.json';
import trCompanySelection from '../apps/web/messages/tr/companySelection.json';
import enAuth from '../apps/web/messages/en/auth.json';

export { CENTRAL_REPORTER_MEMBERSHIP, MEMBERSHIP_HEADER };

export const PASSWORD = process.env.TONYAI_TEST_PASSWORD ?? 'TonyAI-CI!2026';
/** The `masterkey` (INC-2.6 §1, "godmode"): the whole organisation, no grant.
 *  Decides every masterkey's record (its own as a self-approval, audited
 *  `self_approve`), every super_admin's record, and every record of a company with no active
 *  super_admin (TonyAI Trading in the seed, the fallback company). */
export const ADMIN_EMAIL = 'admin@tonyai.local';
/** The seed's second masterkey (Phase 3, Bug Report v5 item 04): decides the same records as `ADMIN_EMAIL`. */
export const ADMIN2_EMAIL = 'admin2@tonyai.local';
/** The `standard_user`: Energy and Logistics, every category ticked — the
 *  seed's carried-over account with two companies (ruling R6). */
export const ENTRY_EMAIL = 'entry@tonyai.local';
/** An `auditor` (a former consultant, ruling R2): reads the whole organisation,
 * decides, enters, voids and unlocks nothing. Seeded with no per-subsidiary
 * access rows on purpose — an auditor's visibility comes from the organisation,
 * so granting rows here would hide a regression in that guard branch. */
export const AUDITOR_EMAIL = 'review@tonyai.local';
/** The `super_admin`: granted every seed company but TonyAI Trading. Decides
 * the standard user's records in its companies (`recordApprover`), never its
 * own (a masterkey decides those) and never Trading's. */
export const APPROVER_EMAIL = 'approver@tonyai.local';
/** The second `auditor` (a former executive viewer): org-wide reads, no writes. */
export const VIEWER_EMAIL = 'viewer@tonyai.local';
/** Roles per company (phase3 design D1, Bug Report v5 item 01): a super_admin in
 *  TonyAI Gas and a standard user in TonyAI Mfg (Electricity) — two memberships. */
export const DUAL_EMAIL = 'dual@tonyai.local';
/** A central reporter only (item 05): TonyAI Gas and TonyAI Mfg, Mobile
 *  Combustion, no company role — one membership, so never the company picker. */
export const REPORTER_EMAIL = 'reporter@tonyai.local';

// NestJS API (versioned prefix). Absolute so it ignores the page baseURL.
export const API_BASE = 'http://localhost:3001/api/v1';

/**
 * Seeded subsidiaries (stable UUIDs from packages/db seed). `entry-accessible`
 * marks the two the standard user is granted (Energy + Logistics); the
 * super_admin holds every one but Trading.
 */
export const SUB = {
  energy: '22222222-2222-2222-2222-222222220001', // TonyAI Energy · TR · entry-accessible
  gas: '22222222-2222-2222-2222-222222220002', // TonyAI Gas · UK
  mfg: '22222222-2222-2222-2222-222222220003', // TonyAI Mfg · EU
  logistics: '22222222-2222-2222-2222-222222220004', // TonyAI Logistics · TR · entry-accessible
  trading: '22222222-2222-2222-2222-222222220005', // TonyAI Trading · UK · no super_admin (the fallback company)
  // The group tree (inc26-group-tree): the seed's demonstration nodes. The
  // root's id is the seed's on a fresh database (CI); a database carried over
  // from before the tree has its own root — read it by type, never by this id.
  sectorGroup: '22222222-2222-2222-2222-222222220006', // TonyAI Energy & Utilities Group · a label
  childCompany: '22222222-2222-2222-2222-222222220007', // TonyAI Energy Services · under Energy · approver@ created it
  associate: '22222222-2222-2222-2222-222222220008', // Bosphorus Associates · outside Scope 1 and 2
} as const;

/** Of the seed organisation's nine company nodes (the root, five companies, a
 *  sector group, a child company and an associate), the company register's
 *  rows: every node but the sector group
 *  (Phase 3, item 10 — the register lists companies, design D9). */
export const SEED_REGISTER_COUNT = 8;
/** Of those, the reporting set — the nodes that hold records (no sector group,
 *  no associate): what the dashboard counts. */
export const SEED_REPORTING_COUNT = 7;

/** A subsidiary OUTSIDE `entry@tonyai.local`'s access set. The seed has a
 * single organisation, so this proves access-set isolation, not cross-ORG
 * isolation — a second seeded org would be needed for that. */
export const OUT_OF_SCOPE_SUB = SUB.mfg;

/**
 * The seed is monthly-only in E2E_YEAR, so the whole `quarterly` space is unseeded.
 * Every E2E write lives there (distinct subsidiary per test → no tuple/baseline
 * collisions) and the teardown wipes all quarterly rows — the seed is untouched.
 */
// Must track the seed's DEMO_YEAR: the invariant is "the seed is monthly-only in
// this year, so the whole quarterly space is ours". Point it at a different year
// and the teardown stops reclaiming what the specs write.
export const E2E_YEAR = 2026;
export const E2E_PERIOD = 'quarterly';

// --- Memberships (phase3 design D3, D4) --------------------------------------

/**
 * A person works under one MEMBERSHIP at a time: a company role (its key is
 * the company's id), the central reporter grant (`CENTRAL_REPORTER_MEMBERSHIP`)
 * or, for a masterkey or an auditor, any company of the organisation that
 * holds records (the root's tile is "the whole organisation"). The web sends
 * the chosen one as `X-TonyAI-Membership`; the API answers a person with
 * several and none named `409 company_selection_required`.
 *
 * `ROOT_MEMBERSHIP` is this suite's own sentinel for the root's tile, whose
 * id is read by type on a carried-over database (see `SUB`): `login` finds it
 * by its "Whole organisation" note. As an API membership it means no header,
 * which an organisation-wide role reads as the whole organisation.
 */
export const ROOT_MEMBERSHIP = 'root';

/** The seed's company roles and central reporter grants, person by person (`packages/db/prisma/seed.ts`). */
export const SEED_MEMBERSHIPS: Readonly<Record<string, { companies: Readonly<Record<string, CompanyRole>>; grant: readonly string[] }>> = {
  [ENTRY_EMAIL]: { companies: { [SUB.energy]: 'standard_user' }, grant: [SUB.logistics] },
  [APPROVER_EMAIL]: {
    companies: {
      [SUB.energy]: 'super_admin',
      [SUB.gas]: 'super_admin',
      [SUB.mfg]: 'super_admin',
      [SUB.logistics]: 'super_admin',
      [SUB.childCompany]: 'super_admin',
    },
    grant: [],
  },
  [DUAL_EMAIL]: { companies: { [SUB.gas]: 'super_admin', [SUB.mfg]: 'standard_user' }, grant: [] },
  [REPORTER_EMAIL]: { companies: {}, grant: [SUB.gas, SUB.mfg] },
};

/** The organisation-wide seed accounts: the picker's root tile by default, no header at the API. */
const ORGANISATION_WIDE = new Set([ADMIN_EMAIL, ADMIN2_EMAIL, AUDITOR_EMAIL, VIEWER_EMAIL]);

/**
 * The membership a seed person works under when a spec names none, chosen so
 * the specs written before memberships keep their meaning: `entry@` its own
 * company TonyAI Energy (not its Logistics grant), `approver@` TonyAI Energy
 * (the company of `entry@`'s records it decides), `dual@` TonyAI Gas (its
 * super_admin role), and the organisation-wide roles the whole organisation.
 * A person with one membership (`reporter@`) needs none.
 */
export const DEFAULT_MEMBERSHIP: Readonly<Record<string, string>> = {
  [ENTRY_EMAIL]: SUB.energy,
  [APPROVER_EMAIL]: SUB.energy,
  [DUAL_EMAIL]: SUB.gas,
  [ADMIN_EMAIL]: ROOT_MEMBERSHIP,
  [ADMIN2_EMAIL]: ROOT_MEMBERSHIP,
  [AUDITOR_EMAIL]: ROOT_MEMBERSHIP,
  [VIEWER_EMAIL]: ROOT_MEMBERSHIP,
};

/**
 * The membership under which a seed person reaches `subsidiaryId`: its company
 * role there, else its central reporter grant when the grant names it, else
 * its default. Organisation-wide roles need none (undefined).
 */
export function membershipFor(email: string | undefined, subsidiaryId: string): string | undefined {
  if (email) email = bulkMembershipModels.get(email) ?? email;
  if (!email || ORGANISATION_WIDE.has(email)) return undefined;
  const seed = SEED_MEMBERSHIPS[email];
  if (seed?.companies[subsidiaryId]) return subsidiaryId;
  if (seed?.grant.includes(subsidiaryId)) return CENTRAL_REPORTER_MEMBERSHIP;
  return DEFAULT_MEMBERSHIP[email];
}

// --- Login (UI) -------------------------------------------------------------

/**
 * Switch to another user mid-test. Goes through the app's own Sign out rather
 * than clearing storage: an active session makes `/login` redirect straight to
 * the dashboard, so `login()` alone would silently keep the previous user.
 */
export async function switchUser(page: Page, email: string, options: LoginOptions = {}): Promise<void> {
  // A test id, not the English label: the user may be signed in to the Turkish UI.
  await page.getByTestId('sign-out').click();
  await page.waitForURL('**/login');
  await login(page, email, options);
}

export interface LoginOptions {
  /** For flows testing another screen, skip the extra dashboard round trip after tile selection. */
  destination?: '/data-entry' | '/review' | '/users' | '/subsidiaries' | `/?${string}`;
  password?: string;
  /**
   * The tile to choose on the company picker (phase3 design D4): a company id,
   * `CENTRAL_REPORTER_MEMBERSHIP` or `ROOT_MEMBERSHIP`. Left out, the person's
   * `DEFAULT_MEMBERSHIP` — or, for an account the seed does not hold, the
   * root's tile when there is one, else the first tile. A person with one
   * membership is taken straight through and never sees the picker.
   */
  membership?: string;
}

/**
 * Logs in via the real Supabase-backed login form and waits to land on the
 * dashboard by default, or the requested destination. A person
 * with several memberships meets the company picker first; the tile chosen is
 * `options.membership` (see `LoginOptions`). A string third argument is the
 * password, as before memberships.
 */
export async function login(page: Page, email: string, options: string | LoginOptions = {}): Promise<void> {
  const { password = PASSWORD, membership, destination } = typeof options === 'string' ? { password: options } : options;
  await page.goto('/login');
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await landAfterSignIn(page, membership ?? DEFAULT_MEMBERSHIP[email], destination);
}

/**
 * After a sign-in the app routes to "/" (the dashboard), or, for a person with
 * several memberships and none chosen in this tab, to `/select-company`.
 * Titles are found by test id, so a user whose profile language is Turkish
 * signs in the same way (LP4-04 slice 2 PR B).
 */
export async function landAfterSignIn(
  page: Page,
  membership?: string,
  destination?: LoginOptions['destination'],
): Promise<void> {
  const dashboard = page.getByTestId('dashboard-title');
  const picker = page.getByTestId('select-company-title');
  await expect(dashboard.or(picker)).toBeVisible();
  if (destination) {
    if (await picker.isVisible()) await selectTile(page, membership);
    const current = new URL(page.url());
    if (current.pathname + current.search !== destination) await page.goto(destination);
    return;
  }
  if (await picker.isVisible()) await chooseMembership(page, membership);
  await page.waitForURL((url) => url.pathname === '/');
  await expect(dashboard).toBeVisible();
}

/**
 * PR2 (company-selection): where a tile opens — Companies for an
 * administrative or auditor company choice, the dashboard for data entry,
 * the entry workspace for the central reporter tile.
 */
export const TILE_DESTINATIONS = ['/', '/subsidiaries', '/data-entry'] as const;

/** The root company's tile on the picker: the one that says "Whole organisation" (either language). */
export function rootMembershipTile(page: Page) {
  const note = new RegExp(`${escapeRegExp(enCompanySelection.wholeOrganisation)}|${escapeRegExp(trCompanySelection.wholeOrganisation)}`);
  return page.getByTestId('select-company-tiles').getByRole('button').filter({ hasText: note });
}

/** A membership's tile on the picker, by its key (or `ROOT_MEMBERSHIP`). */
export function membershipTile(page: Page, membership: string) {
  return membership === ROOT_MEMBERSHIP ? rootMembershipTile(page) : page.getByTestId(`membership-tile-${membership}`);
}

/**
 * On `/select-company`: choose a tile and wait for the dashboard. With no
 * membership named, the root's tile when there is one, else the first.
 */
export async function chooseMembership(page: Page, membership?: string): Promise<void> {
  await selectTile(page, membership);
  if (new URL(page.url()).pathname !== '/') await page.goto('/');
  await expect(page.getByTestId('dashboard-title')).toBeVisible();
}

async function selectTile(page: Page, membership?: string): Promise<void> {
  await expect(page.getByTestId('select-company-title')).toBeVisible();
  const tiles = page.getByTestId('select-company-tiles').getByRole('button');
  await expect(tiles.first()).toBeVisible();
  let tile;
  if (membership !== undefined) tile = membershipTile(page, membership);
  else tile = (await rootMembershipTile(page).count()) > 0 ? rootMembershipTile(page) : tiles.first();
  await tile.click();
  // Wait for the real membership switch before opening another screen.
  await page.waitForURL((url) => (TILE_DESTINATIONS as readonly string[]).includes(url.pathname));
}

/** The tab's stored selection (`MEMBERSHIP_STORAGE_KEY` in `apps/web/lib/store.ts`): per tab, in sessionStorage. */
export const MEMBERSHIP_STORAGE_KEY = 'tonyai.selectedMembership';

export async function storedMembership(page: Page): Promise<{ userId: string; key: string } | null> {
  const raw = await page.evaluate((key) => window.sessionStorage.getItem(key), MEMBERSHIP_STORAGE_KEY);
  return raw ? (JSON.parse(raw) as { userId: string; key: string }) : null;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Every seed user back to English (globalSetup), through the API as the user would. */
export async function resetSeedLanguages(request: APIRequestContext): Promise<void> {
  for (const email of [ADMIN_EMAIL, ADMIN2_EMAIL, APPROVER_EMAIL, ENTRY_EMAIL, AUDITOR_EMAIL, VIEWER_EMAIL, DUAL_EMAIL, REPORTER_EMAIL]) {
    const token = await getAccessToken(request, email);
    const res = await request.patch(`${API_BASE}/me/preferences`, { headers: bearer(token), data: { language: 'en' } });
    if (res.status() !== 200) throw new Error(`reset language of ${email}: ${res.status()}`);
  }
}

/**
 * The seed users' roles that specs may change (the admin, the acting
 * masterkey, cannot change its own and is always `masterkey`).
 */
export const SEED_ROLES: ReadonlyArray<readonly [string, UserRole]> = [
  [APPROVER_EMAIL, 'super_admin'],
  [ENTRY_EMAIL, 'standard_user'],
  [AUDITOR_EMAIL, 'auditor'],
  [VIEWER_EMAIL, 'auditor'],
];

/** `entry@tonyai.local`'s companies in the seed, with their kinds
 *  (inc26-central-reporter-onboarding): TonyAI Energy its main company,
 *  TonyAI Logistics a company of its central reporter grant. */
export const SEED_ENTRY_ACCESS: ReadonlyArray<{ subsidiaryId: string; kind: 'assigned' | 'central_reporter' }> = [
  { subsidiaryId: SUB.energy, kind: 'assigned' },
  { subsidiaryId: SUB.logistics, kind: 'central_reporter' },
];
/** The seed standard user's main company, and its grant's company. */
export const SEED_ENTRY_MAIN = SUB.energy;
export const SEED_ENTRY_GRANT = SUB.logistics;
/** The categories ticked on each of the standard user's seed grants: all thirteen, sorted, as the seed writes them. */
export const SEED_ENTRY_CATEGORIES: readonly Category[] = [...CATEGORIES].sort();
/** `approver@tonyai.local`'s grants in the seed: every company but TonyAI Trading, the fallback
 *  company — and the child company it created under Energy (inc26-group-tree). */
export const SEED_APPROVER_GRANTS: readonly string[] = [SUB.energy, SUB.gas, SUB.mfg, SUB.logistics, SUB.childCompany];

/** A company role row as the seed writes it (phase3 design D1): the company, the role held there, a standard user's categories. */
type SeedCompanyRow = { subsidiaryId: string; role: CompanyRole; categories: Category[] };
/** A central reporter grant as the seed writes it: its companies, its one category list and the role it names. */
type SeedGrant = { subsidiaryIds: string[]; categories: Category[]; role: CompanyRole };

/** The seed's company role rows and central reporter grant of every granted seed person. */
export const SEED_ACCESS: ReadonlyArray<{ email: string; companies: SeedCompanyRow[]; grant: SeedGrant | null }> = [
  {
    email: APPROVER_EMAIL,
    companies: SEED_APPROVER_GRANTS.map((subsidiaryId) => ({ subsidiaryId, role: 'super_admin' as const, categories: [] })),
    grant: null,
  },
  {
    email: ENTRY_EMAIL,
    companies: [{ subsidiaryId: SEED_ENTRY_MAIN, role: 'standard_user', categories: [...SEED_ENTRY_CATEGORIES] }],
    grant: { subsidiaryIds: [SEED_ENTRY_GRANT], categories: [...SEED_ENTRY_CATEGORIES], role: 'standard_user' },
  },
  {
    email: DUAL_EMAIL,
    companies: [
      { subsidiaryId: SUB.gas, role: 'super_admin', categories: [] },
      { subsidiaryId: SUB.mfg, role: 'standard_user', categories: ['Electricity'] },
    ],
    grant: null,
  },
  {
    email: REPORTER_EMAIL,
    companies: [],
    grant: { subsidiaryIds: [SUB.gas, SUB.mfg], categories: ['Mobile Combustion'], role: 'standard_user' },
  },
];

/** A person's rows as one comparable key: company, kind, role (when stated) and categories, in any order. */
function accessKey(rows: ReadonlyArray<{ subsidiaryId: string; categories: readonly string[]; kind?: string; role?: string | null }>): string {
  return rows
    .map((g) => `${g.subsidiaryId}:${g.kind ?? 'assigned'}:${g.role ?? ''}:${[...g.categories].sort().join('|')}`)
    .sort()
    .join(',');
}

/**
 * Every seed user back to its seed role, and every granted seed person back to
 * its seed company roles and central reporter grant (globalSetup, and around
 * the specs that change them: `users-access.spec.ts`,
 * `roles-approval-chain.spec.ts`, `central-reporter.spec.ts`). A run killed
 * mid-test skips that spec's hooks; globalSetup repairs it before any spec
 * that relies on the seed's access runs. Changes only what differs.
 *
 * The masterkey API (phase3 design D1, D5)
 * sets account roles (a change to or from an organisation-wide role withdraws
 * the company roles, so those come after), every company role with its
 * categories (`PUT /users/:id/access`, the complete set — the
 * one-company rule R6 and its owner-written fallback are gone), and the
 * withdrawal of central reporter grants. The local seed's standing grants predate
 * year-specific previews and include categories outside the boundary vocabulary.
 * Restore those fixture rows on the guarded local owner connection, as the seed does.
 */
export async function resetSeedAccess(request: APIRequestContext): Promise<void> {
  const admin = await getAccessToken(request, ADMIN_EMAIL);
  const read = async () => {
    const users = await listAllPages<UserSummaryDTO>(request, admin, '/users');
    return (email: string) => {
      const user = users.find((u) => u.email === email);
      if (!user) throw new Error(`seed user ${email} not found`);
      return user;
    };
  };
  let find = await read();
  let changedRole = false;
  for (const [email, role] of SEED_ROLES) {
    const user = find(email);
    if (user.role === role) continue;
    const res = await request.patch(`${API_BASE}/users/${user.id}/role`, { headers: bearer(admin), data: { role } });
    if (res.status() !== 200) throw new Error(`reset role of ${email}: ${res.status()} ${await res.text()}`);
    changedRole = true;
  }
  if (changedRole) find = await read();

  for (const seed of SEED_ACCESS) {
    const user = find(seed.email);
    const rows = user.access as Array<UserAccessGrantDTO & { kind?: string }>;
    const companyRows = rows.filter((g) => g.kind !== 'central_reporter');
    const grantRows = rows.filter((g) => g.kind === 'central_reporter');
    if (accessKey(companyRows) !== accessKey(seed.companies)) {
      const res = await request.put(`${API_BASE}/users/${user.id}/access`, {
        headers: bearer(admin),
        data: { access: seed.companies },
      });
      if (res.status() !== 200) throw new Error(`reset the company roles of ${seed.email}: ${res.status()} ${await res.text()}`);
    }
    const wanted = seed.grant
      ? seed.grant.subsidiaryIds.map((subsidiaryId) => ({ subsidiaryId, kind: 'central_reporter', role: seed.grant!.role, categories: seed.grant!.categories }))
      : [];
    if (accessKey(grantRows) === accessKey(wanted)) continue;
    if (seed.grant) {
      await withOwner(prisma => prisma.$transaction(async tx => {
        await tx.$executeRawUnsafe(
          `DELETE FROM user_subsidiary_access WHERE user_id = $1::uuid AND kind = 'central_reporter'`, user.id,
        );
        for (const row of wanted) {
          const inserted = await tx.$executeRawUnsafe(
            `INSERT INTO user_subsidiary_access (user_id, organisation_id, subsidiary_id, categories, kind, role)
             SELECT id, organisation_id, $3::uuid, $4::text[], 'central_reporter', $5::"UserRole"
             FROM profiles WHERE id = $1::uuid AND email = $2`,
            user.id, seed.email, row.subsidiaryId, row.categories, row.role,
          );
          if (inserted !== 1) throw new Error(`Missing local seed profile for ${seed.email}`);
        }
      }));
    } else {
      const res = await request.put(`${API_BASE}/users/${user.id}/central-reporter-grant`, {
        headers: bearer(admin), data: { role: 'standard_user', subsidiaryIds: [], categories: [] },
      });
      if (res.status() !== 200) throw new Error(`reset the central reporter grant of ${seed.email}: ${res.status()} ${await res.text()}`);
    }
  }
}

/**
 * Sets a person's central reporter grant rows directly, one category list per
 * company (phase3-round2 task 4.1: under the central reporter membership the
 * categories follow the selected company), on the guarded local owner
 * connection — the way `resetSeedAccess` restores the seed's own rows, since
 * the masterkey API writes one category list for every company of a grant.
 * Restore with `resetSeedAccess`.
 */
export async function setCentralReporterRows(
  email: string,
  rows: ReadonlyArray<{ subsidiaryId: string; categories: readonly Category[] }>,
  role: CompanyRole = 'standard_user',
): Promise<void> {
  await withOwner((prisma) =>
    prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        `DELETE FROM user_subsidiary_access a USING profiles p
          WHERE a.user_id = p.id AND p.email = $1 AND a.kind = 'central_reporter'`,
        email,
      );
      for (const row of rows) {
        const inserted = await tx.$executeRawUnsafe(
          `INSERT INTO user_subsidiary_access (user_id, organisation_id, subsidiary_id, categories, kind, role)
           SELECT id, organisation_id, $2::uuid, $3::text[], 'central_reporter', $4::"UserRole"
           FROM profiles WHERE email = $1`,
          email, row.subsidiaryId, [...row.categories], role,
        );
        if (inserted !== 1) throw new Error(`Missing local profile for ${email}`);
      }
    }),
  );
}

/**
 * The company register (PR2, task 3.3): Companies opens on the company TREE
 * for a masterkey, an auditor and a super_admin, with a Tree/List switch; the
 * register (`register-row-*`, `subsidiaryRows`) shows only in List. A
 * standard user and the central reporter hold no tree and see the register
 * at `/subsidiaries` itself; this address shows it to every reader.
 */
export const COMPANY_REGISTER_PATH = '/subsidiaries?view=list';

/** Rows in the live "Subsidiary register" table on /subsidiaries (excludes header). */
export function subsidiaryRows(page: Page) {
  return page.locator('table tbody tr');
}

/**
 * Pick an option from a shadcn/Radix `Select` identified by its field's exact
 * Label text (e.g. "Value", "Subsidiary"). Field-scoped so it survives the async
 * skeleton and select ordering, and — unlike matching the trigger's accessible
 * name — it isn't affected by how Radix composes the trigger's name. Waits for
 * the listbox to close so the overlay can't swallow the next interaction.
 */
/**
 * NOTE: this resolves the field by an EXACT label match, so it breaks with a
 * strict-mode violation when two fields share a label — on `/data-entry` both
 * "Activity data" and "Additional context" have a `Unit`. For those, address the
 * control by the option it currently displays instead.
 */
export async function pickByFieldLabel(page: Page, fieldLabel: string, optionName: string): Promise<void> {
  if (fieldLabel === enEntry.category || fieldLabel === trEntry.category) {
    const picker = page.getByTestId('entry-category-picker');
    if (new URL(page.url()).pathname === '/data-entry') {
      const entry = fieldLabel === enEntry.category ? enEntry : trEntry;
      const names = fieldLabel === enEntry.category ? enCategories : trCategories;
      const group = CATEGORY_PRESENTATION[0].nodes.find(node =>
        node.kind === 'group' && node.children.some(c => names[c] === optionName));
      await picker.getByRole('combobox', {name: fieldLabel, exact: true}).click();
      if (group?.kind === 'group') {
        await page.getByRole('option', {name:entry.presentation[group.key], exact:true}).click();
        await picker.getByRole('combobox', {name:entry.presentation.type, exact:true}).click();
      }
      await page.getByRole('option', {name:optionName, exact:true}).click();
      await expect(page.getByRole('listbox')).toHaveCount(0);
      return;
    }
  }
  const field = page.locator('div.space-y-2', { has: page.getByText(fieldLabel, { exact: true }) });
  await field.getByRole('combobox').click();
  await page.getByRole('option', { name: optionName, exact: true }).click();
  await expect(page.getByRole('option', { name: optionName, exact: true })).toBeHidden();
}

/** Select a subsidiary on /data-entry (the "Subsidiary" field). */
export function selectSubsidiary(page: Page, optionName: string): Promise<void> {
  return pickByFieldLabel(page, 'Subsidiary', optionName);
}

// --- Environment (populated by playwright.config.ts before anything runs) ----

/** Local Supabase URL + anon key, loaded from apps/web/.env.local by the config. */
export function supabaseEnv(): { url: string; anon: string } {
  const url = process.env.E2E_SUPABASE_URL;
  const anon = process.env.E2E_SUPABASE_ANON_KEY;
  if (!url || !anon) {
    throw new Error(
      'E2E_SUPABASE_URL / E2E_SUPABASE_ANON_KEY not set — see the env loader in playwright.config.ts.',
    );
  }
  return { url, anon };
}

// --- API tokens + helpers ---------------------------------------------------

/** Whose token is whose: filled by `getAccessToken`, read by `bearer` for the default membership. */
const tokenOwners = new Map<string, string>();

/** The seed account a token was granted to (`getAccessToken`), if this run granted it. */
export function tokenOwner(token: string): string | undefined {
  return tokenOwners.get(token);
}

/**
 * The request headers of a token, with the membership it acts under (phase3
 * design D3) as `X-TonyAI-Membership`:
 *  - `membership` left out: the token's person's `DEFAULT_MEMBERSHIP` (none
 *    for an organisation-wide role, which then reads the whole organisation,
 *    and none for an account the seed does not hold);
 *  - a company id or `CENTRAL_REPORTER_MEMBERSHIP`: that membership;
 *  - `null` or `ROOT_MEMBERSHIP`: no header at all — what a person with
 *    several memberships is answered `409 company_selection_required` for.
 */
export function bearer(token: string, membership?: string | null): Record<string, string> {
  const email = tokenOwners.get(token) ?? '';
  const chosen = membership === undefined ? DEFAULT_MEMBERSHIP[bulkMembershipModels.get(email) ?? email] : membership;
  return chosen && chosen !== ROOT_MEMBERSHIP
    ? { Authorization: `Bearer ${token}`, [MEMBERSHIP_HEADER]: chosen }
    : { Authorization: `Bearer ${token}` };
}

/** The headers under which a token's seed person reaches `subsidiaryId` (`membershipFor`). */
export function bearerFor(token: string, subsidiaryId: string): Record<string, string> {
  return bearer(token, membershipFor(tokenOwners.get(token), subsidiaryId));
}

/**
 * Password-grant a Supabase access token — the same JWT the NestJS guard
 * verifies. The token is never minted or parsed here, so this works under both
 * signing schemes (HS256 shared secret and asymmetric/JWKS). Used both to drive
 * API-only arrange/act steps (approve has no UI) and by the RLS probes. The
 * token is remembered as `email`'s, so `bearer(token)` names its default
 * membership.
 */
export async function getAccessToken(
  request: APIRequestContext,
  email: string,
  password = PASSWORD,
): Promise<string> {
  const { url, anon } = supabaseEnv();
  const res = await request.post(`${url}/auth/v1/token?grant_type=password`, {
    headers: { apikey: anon, 'Content-Type': 'application/json' },
    data: { email, password },
  });
  if (!res.ok()) {
    throw new Error(`token grant failed for ${email}: ${res.status()} ${await res.text()}`);
  }
  const token = (await res.json()).access_token as string;
  tokenOwners.set(token, email);
  return token;
}

// Shared evidence fixture: a tiny but REAL PDF. Since LP1-02 the API checks the
// bytes against the declared type, so a placeholder of another shape is refused.
export const EVIDENCE_FIXTURE = resolve(__dirname, 'fixtures/sample-invoice.pdf');

/**
 * The activity type the suite gives a record of a typed category when a spec
 * names none (LP3-03: a new Fuel, Mobile Combustion or Refrigerants record must
 * name its fuel or gas). Diesel is the one typed factor the seed's placeholder
 * library carries (`packages/db/prisma/factor-library.ts`).
 */
export const E2E_ACTIVITY_TYPE: Readonly<Record<string, string>> = {
  Fuel: 'diesel',
  'Mobile Combustion': 'diesel',
  Refrigerants: 'R-410A',
};

/** The activity type a record of `category` is entered with, or null. */
export function e2eActivityTypeFor(category: string): string | null {
  return E2E_ACTIVITY_TYPE[category] ?? null;
}

interface CommittedRecordInput {
  subsidiaryId: string;
  /** Attribute the record to an operational location instead of the subsidiary
   *  as a whole. Also widens the uniqueness tuple, so a located record cannot
   *  collide with a company-level one for the same category and period. */
  locationId?: string | null;
  category: string;
  /** Defaults to `e2eActivityTypeFor(category)`; pass null for an implicit category. */
  activityType?: string | null;
  periodValue: string;
  activityValue: number;
  activityUnit?: string;
  reportingYear?: number;
  reportingPeriod?: string;
  /** Category inputs where the geography takes them, e.g. a TR Refrigerants
   *  record's equipment lines. Omitted from the request when not given. */
  parameters?: Record<string, unknown>;
  /** The author's reason, needed to submit a record the anomaly check flags. */
  varianceReason?: string | null;
  /** The membership to write under (`bearer`); left out, the one `bearerFor` finds for the company. */
  membership?: string | null;
}

/**
 * Arrange a committed (submitted) activity record via the API: create draft →
 * attach evidence (every seeded factor category is evidence-required) → submit.
 * Returns the record id. Used to build anomaly baselines that would be tedious
 * to create through the UI.
 */
export async function createCommittedRecord(
  request: APIRequestContext,
  token: string,
  input: CommittedRecordInput,
): Promise<string> {
  // Under the membership that reaches the company: `entry@` enters TonyAI
  // Logistics as its central reporter, `approver@` each company under its own role there.
  const headers = input.membership !== undefined ? bearer(token, input.membership) : bearerFor(token, input.subsidiaryId);
  const create = await request.post(`${API_BASE}/activity-records`, {
    headers,
    data: {
      subsidiaryId: input.subsidiaryId,
      locationId: input.locationId ?? null,
      reportingYear: input.reportingYear ?? E2E_YEAR,
      reportingPeriod: input.reportingPeriod ?? E2E_PERIOD,
      periodValue: input.periodValue,
      category: input.category,
      activityType: input.activityType !== undefined ? input.activityType : e2eActivityTypeFor(input.category),
      activityValue: input.activityValue,
      activityUnit: input.activityUnit ?? 'kWh',
      ...(input.parameters ? { parameters: input.parameters } : {}),
      varianceReason: input.varianceReason ?? null,
      input: null,
    },
  });
  if (!create.ok()) throw new Error(`create failed: ${create.status()} ${await create.text()}`);
  const rec = await create.json();

  const upload = await request.post(`${API_BASE}/activity-records/${rec.id}/evidence`, {
    headers,
    multipart: {
      file: { name: 'sample-invoice.pdf', mimeType: 'application/pdf', buffer: readFileSync(EVIDENCE_FIXTURE) },
    },
  });
  if (!upload.ok()) throw new Error(`evidence upload failed: ${upload.status()} ${await upload.text()}`);

  const submit = await request.post(`${API_BASE}/activity-records/${rec.id}/submit`, { headers });
  if (!submit.ok()) throw new Error(`submit failed: ${submit.status()} ${await submit.text()}`);
  return rec.id as string;
}

/**
 * A submitted record whose stored activity type no screen or API write can
 * produce today — the legacy `unspecified`, a value no category lists, or none
 * on a typed category — as a record written before those rules held. The API
 * creates it as a draft (so its calculation is a real one); the database owner
 * (`E2E_OWNER_DATABASE_URL`, local or CI only) then sets `storedActivityType`
 * while it is still a draft and moves it to `submitted`, which only the owner
 * and the API's login may do (TA005, TA006), both in one transaction. The id
 * goes into `created` as soon as the draft exists, so the caller's teardown
 * (`deleteRecordsAsService(request, created)`) removes it even when a later
 * step fails. Returns the record id.
 */
export async function createLegacySubmittedRecord(
  request: APIRequestContext,
  token: string,
  input: CommittedRecordInput,
  storedActivityType: string | null,
  created: string[],
): Promise<string> {
  const headers = input.membership !== undefined ? bearer(token, input.membership) : bearerFor(token, input.subsidiaryId);
  const create = await request.post(`${API_BASE}/activity-records`, {
    headers,
    data: {
      subsidiaryId: input.subsidiaryId,
      locationId: input.locationId ?? null,
      reportingYear: input.reportingYear ?? E2E_YEAR,
      reportingPeriod: input.reportingPeriod ?? E2E_PERIOD,
      periodValue: input.periodValue,
      category: input.category,
      activityType: input.activityType !== undefined ? input.activityType : e2eActivityTypeFor(input.category),
      activityValue: input.activityValue,
      activityUnit: input.activityUnit ?? 'kWh',
      varianceReason: null,
      input: null,
    },
  });
  if (!create.ok()) throw new Error(`create failed: ${create.status()} ${await create.text()}`);
  const id = (await create.json()).id as string;
  created.push(id);
  await withOwner((owner) =>
    owner.$transaction(async (tx) => {
      const typed = await tx.$executeRawUnsafe(
        `UPDATE activity_records SET activity_type = $2 WHERE id = $1::uuid AND status = 'draft'`,
        id,
        storedActivityType,
      );
      if (typed !== 1) throw new Error(`legacy record ${id}: ${typed} rows typed`);
      const submitted = await tx.$executeRawUnsafe(
        `UPDATE activity_records SET status = 'submitted', submitted_at = now(), submission_count = 1, updated_at = now() WHERE id = $1::uuid`,
        id,
      );
      if (submitted !== 1) throw new Error(`legacy record ${id}: ${submitted} rows submitted`);
    }),
  );
  return id;
}

/**
 * Turns an editable gas record into a shape stored before specification v3.1,
 * which the API no longer takes: Sm³ with a billed gross value or another net
 * value, or m³ with a net value.
 */
export async function storeFormerGasShape(
  id: string,
  unit: 'cubic_metres' | 'standard_cubic_metres',
  parameters: Record<string, number>,
): Promise<void> {
  const changed = await withOwner((owner) =>
    owner.$executeRawUnsafe(
      `UPDATE activity_records SET activity_unit = $2, parameters = $3::jsonb
        WHERE id = $1::uuid AND status IN ('draft', 'rejected') AND category = 'Natural Gas'`,
      id, unit, JSON.stringify(parameters),
    ),
  );
  if (changed !== 1) throw new Error(`former gas shape ${id}: ${changed} rows changed`);
}

/** Closes an E2E site: no screen or endpoint closes a single location. */
export async function closeE2ELocation(id: string): Promise<void> {
  const changed = await withOwner((owner) =>
    owner.$executeRawUnsafe(`UPDATE locations l SET retired_at = now(), retired_by = p.id FROM profiles p
        WHERE l.id = $1::uuid AND l.name LIKE 'E2E %' AND p.email = $2`, id, ADMIN_EMAIL),
  );
  if (changed !== 1) throw new Error(`close ${id}: ${changed} rows changed`);
}

/**
 * Find one activity record by its full reporting-entity tuple (for the API
 * approve step). Includes `locationId` (default `null` = subsidiary-level) so a
 * location-level twin with the same category/period can't be picked by mistake.
 */
export async function findRecordId(
  request: APIRequestContext,
  token: string,
  q: {
    subsidiaryId: string;
    category: string;
    periodValue: string;
    reportingPeriod?: string;
    locationId?: string | null;
  },
): Promise<string> {
  // Narrowed by the server (LP4-05 PR C), never searched for in a first page;
  // newest first, as the list always was.
  const search = new URLSearchParams({
    subsidiaryId: q.subsidiaryId,
    category: q.category,
    period: q.reportingPeriod ?? E2E_PERIOD,
    periodValue: q.periodValue,
    locationId: q.locationId ?? 'none',
    limit: '1',
  });
  const res = await request.get(`${API_BASE}/activity-records?${search}`, { headers: bearerFor(token, q.subsidiaryId) });
  if (!res.ok()) throw new Error(`list failed: ${res.status()} ${await res.text()}`);
  const page = (await res.json()) as { items: Array<Record<string, string | null>> };
  const rec = page.items.find((r) => r.periodValue === q.periodValue);
  if (!rec) throw new Error(`record not found: ${q.subsidiaryId} ${q.category} ${q.periodValue}`);
  return rec.id as string;
}

/**
 * Every row of a `CursorPage` route, read page by page (LP4-05 PR C). A test's
 * assertion helper — the app's screens never drain a list; they show the pages
 * they have loaded.
 */
export async function listAllPages<T>(request: APIRequestContext, token: string, path: string): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | null = null;
  for (let pages = 0; pages < 1_000; pages++) {
    const query = new URLSearchParams({ limit: '100', ...(cursor ? { cursor } : {}) });
    const res = await request.get(`${API_BASE}${path}${path.includes('?') ? '&' : '?'}${query}`, { headers: bearer(token) });
    expect(res.ok(), `GET ${path}: ${res.status()} ${await res.text()}`).toBe(true);
    const page = (await res.json()) as { items: T[]; nextCursor: string | null };
    items.push(...page.items);
    cursor = page.nextCursor;
    if (cursor === null) return items;
  }
  throw new Error(`GET ${path}: the traversal did not end`);
}

/**
 * The record's `submittedAt` as a reviewer would see it now — the
 * `seenSubmittedAt` an approve or reject must name (BUG-R2-03).
 */
export async function seenSubmittedAt(request: APIRequestContext, token: string, id: string, membership?: string | null): Promise<string | null> {
  const res = await request.get(`${API_BASE}/activity-records/${id}`, { headers: bearer(token, membership) });
  if (!res.ok()) throw new Error(`read for seenSubmittedAt failed: ${res.status()} ${await res.text()}`);
  return ((await res.json()) as { submittedAt: string | null }).submittedAt;
}

/**
 * The seed account that decides a pending record, from the record's own
 * `approver` (`recordApprover`, INC-2.6 §1.1), read as the masterkey (who
 * reads the whole organisation): `masterkey` → `ADMIN_EMAIL`; `super_admin` →
 * `APPROVER_EMAIL`, the seed's one super_admin (a masterkey's own record is a
 * `masterkey` record too, decided by any masterkey — Phase 3, item 04). A record
 * that states no approver is not pending, and that is an error here.
 */
export async function recordDeciderEmail(request: APIRequestContext, id: string): Promise<string> {
  const admin = await getAccessToken(request, ADMIN_EMAIL);
  const res = await request.get(`${API_BASE}/activity-records/${id}`, { headers: bearer(admin) });
  if (!res.ok()) throw new Error(`read for the approver failed: ${res.status()} ${await res.text()}`);
  const record = (await res.json()) as { approver?: RecordApprover | null; createdBy: string; status: string };
  switch (record.approver) {
    case 'masterkey':
      return ADMIN_EMAIL;
    case 'super_admin':
      return APPROVER_EMAIL;
    default:
      throw new Error(`record ${id} states no approver (status "${record.status}"): it is not pending`);
  }
}

/**
 * Approve a submitted record as its approver (`recordDeciderEmail`) — never a
 * caller's guess. Routing is by the author's role: the standard user's record
 * goes to the company's super_admin, or to the masterkey in a company without
 * one; a super_admin's to the masterkey; a masterkey's to itself, audited
 * `self_approve`. Anybody else is refused `not_record_approver`.
 */
export async function approveRecord(request: APIRequestContext, id: string): Promise<void> {
  const email = await recordDeciderEmail(request, id);
  const token = await getAccessToken(request, email);
  // The super_admin decides under its role in the record's own company (phase3 design D3).
  const admin = await getAccessToken(request, ADMIN_EMAIL);
  const record = (await (await request.get(`${API_BASE}/activity-records/${id}`, { headers: bearer(admin) })).json()) as { subsidiaryId: string };
  const membership = membershipFor(email, record.subsidiaryId) ?? null;
  const res = await request.post(`${API_BASE}/activity-records/${id}/approve`, {
    headers: bearer(token, membership),
    data: { seenSubmittedAt: await seenSubmittedAt(request, token, id, membership) },
  });
  if (!res.ok()) throw new Error(`approve failed: ${res.status()} ${await res.text()}`);
}

/** Lock a reporting period (masterkey). Returns the lock id. */
export async function lockPeriod(
  request: APIRequestContext,
  token: string,
  body: { subsidiaryId: string; reportingYear?: number; reportingPeriod?: string; periodValue: string },
): Promise<string> {
  const res = await request.post(`${API_BASE}/period-locks`, {
    headers: bearer(token),
    data: {
      subsidiaryId: body.subsidiaryId,
      reportingYear: body.reportingYear ?? E2E_YEAR,
      reportingPeriod: body.reportingPeriod ?? E2E_PERIOD,
      periodValue: body.periodValue,
    },
  });
  if (!res.ok()) throw new Error(`lock failed: ${res.status()} ${await res.text()}`);
  return (await res.json()).id as string;
}

// --- Teardown ---------------------------------------------------------------

/**
 * Remove every quarterly row (service-role → bypasses RLS). Since the seed is
 * monthly-only, quarterly rows can only have come from E2E, so this is a safe,
 * seed-preserving reset. Evidence rows cascade on the DB FK; a few orphaned
 * storage objects may remain locally (harmless).
 */
/**
 * A cleanup that fails must SAY so.
 *
 * These ran fire-and-forget, so when `prisma migrate reset` wiped the schema
 * grants every delete came back 403 and the suite carried on as if the database
 * had been reset. The rows it left behind then surfaced as tuple collisions in
 * unrelated specs — a 409 four files away is a very expensive way to learn that
 * teardown is broken.
 */
/** Teardown deletes with the service-role key, so it must never be pointed at a
 *  shared database. `supabaseEnv()` reads whatever the local env files say. */
const LOCAL_SUPABASE_HOSTS = ['127.0.0.1', 'localhost'];

/**
 * The owner connection's guard: a postgres URL on a loopback host with no
 * connection parameter at all — Prisma honours `?host=` over the URL's host,
 * so a hostname check alone would pass a redirected connection. Local and CI
 * owner URLs (`supabase status`) carry none.
 */
function assertLocalDatabase(url: string): void {
  let parsed: URL | null;
  try {
    parsed = new URL(url);
  } catch {
    parsed = null;
  }
  if (
    !parsed ||
    !['postgresql:', 'postgres:'].includes(parsed.protocol) ||
    !LOCAL_SUPABASE_HOSTS.includes(parsed.hostname) ||
    [...parsed.searchParams.keys()].length > 0
  ) {
    throw new Error(
      'Refusing to run E2E teardown as the database owner against a URL that is not a plain local database ' +
        '(a postgres URL on 127.0.0.1/localhost with no connection parameters).',
    );
  }
}

function assertLocalTarget(url: string): void {
  // The HOSTNAME, parsed — not a prefix match on the string. A prefix regex
  // reads the userinfo as the host: `http://localhost:54321@evil.example.com`
  // satisfies `^https?://localhost:` while `new URL(url).hostname` is
  // `evil.example.com`. That needs an attacker who can already write the
  // gitignored `.env`, so it was hardening rather than a hole — but this file
  // now puts a factor INSERT, a factor DELETE and a record DELETE behind this
  // one check, so it should mean what it says.
  let hostname: string;
  try {
    hostname = new URL(url).hostname;
  } catch {
    hostname = '';
  }
  if (!LOCAL_SUPABASE_HOSTS.includes(hostname)) {
    throw new Error(
      `Refusing to run E2E teardown against a non-local Supabase (${url}). ` +
        'These deletes bypass RLS.',
    );
  }
}

/**
 * Delete activity records through the database OWNER — the one role K5's
 * delete guard (LP3-03) lets remove a committed record on its own; the
 * service role and the API's runtime role are refused, so a committed figure
 * cannot be deleted and re-inserted rewritten. The owner connection is
 * DIRECT_URL (`E2E_OWNER_DATABASE_URL`), local or CI only, checked like every
 * other teardown target. Returns the failure rather than throwing it, like `del`.
 */
async function deleteRecordsAsOwner(where: Record<string, unknown>): Promise<string | null> {
  return asOwner('activity_records', (prisma) => prisma.activityRecord.deleteMany({ where }));
}

/**
 * Run one teardown step as the database OWNER (DIRECT_URL,
 * `E2E_OWNER_DATABASE_URL`, local or CI only). Since LP4-01 no foreign key's
 * action reaches a record — a subsidiary or a site that holds records is
 * deleted by nobody until its records are — so the teardowns that once let a
 * service-role delete cascade remove the records here first. Returns the
 * failure rather than throwing it, like `del`.
 */
type OwnerDelete = { deleteMany(args: { where: Record<string, unknown> }): Promise<unknown> };
type OwnerClient = { activityRecord: OwnerDelete; subsidiary: OwnerDelete; location: OwnerDelete };
async function asOwner(what: string, step: (prisma: OwnerClient) => Promise<unknown>): Promise<string | null> {
  try {
    await withOwner((prisma) => step(prisma as unknown as OwnerClient));
    return null;
  } catch (e) {
    return `${what} owner delete failed — ${(e as Error).message}`;
  }
}

/**
 * Finishes a registered organisation's setup wizard through the API, as its
 * masterkey (inc26-central-reporter-onboarding, D8): a spec that needs the full
 * tool for a registered account calls it before it navigates there. Answers
 * the organisation's `onboardingCompletedAt`.
 */
export async function finishOnboarding(request: APIRequestContext, email: string, password = PASSWORD): Promise<string> {
  const token = await getAccessToken(request, email, password);
  const res = await request.post(`${API_BASE}/organisation/onboarding/complete`, { headers: bearer(token) });
  if (res.status() !== 200) throw new Error(`finish onboarding for ${email}: ${res.status()} ${await res.text()}`);
  return (await res.json()).onboardingCompletedAt as string;
}

/**
 * Runs `step` on the owner's connection (`E2E_OWNER_DATABASE_URL`, local or CI
 * only), disconnecting after, and throws what it throws. The generated client
 * the seed and the RLS probes use, resolved by path: the e2e suite does not
 * depend on @tonyai/db.
 */
type OwnerSql = {
  $queryRawUnsafe<T = unknown>(sql: string, ...values: unknown[]): Promise<T>;
  $executeRawUnsafe(sql: string, ...values: unknown[]): Promise<number>;
  $transaction<T>(fn: (tx: OwnerSql) => Promise<T>): Promise<T>;
};
async function withOwner<T>(step: (prisma: OwnerSql) => Promise<T>): Promise<T> {
  const ownerUrl = process.env.E2E_OWNER_DATABASE_URL;
  if (!ownerUrl) throw new Error('E2E_OWNER_DATABASE_URL not set (see playwright.config.ts env loader).');
  assertLocalDatabase(ownerUrl);
  const { PrismaClient } = createRequire(__filename)('../packages/db/generated/client');
  const prisma = new PrismaClient({ datasourceUrl: ownerUrl });
  try {
    return await step(prisma);
  } finally {
    await prisma.$disconnect();
  }
}

const companyCell = '00000000-0000-0000-0000-000000000000';
const declarationRestorations: Array<(db: OwnerSql) => Promise<void>> = [];

/** Restore this serial spec's seed cells, including a previously absent selection. */
export async function restoreTestCategories() {
  if (!declarationRestorations.length) return;
  await withOwner(db => db.$transaction(async tx => {
    for (const restore of [...declarationRestorations].reverse()) await restore(tx);
  }));
  declarationRestorations.length = 0;
}

/** The application writer may create the year, company, policy and selection together. */
export async function declareTestCategories(request: APIRequestContext, subsidiaryId: string, year: number, categories: readonly InventoryCategory[], applicability: 'included' | 'excluded' = 'included') {
  const headers = bearer(await getAccessToken(request, ADMIN_EMAIL));
  for (const category of categories) {
    const args = [subsidiaryId, year, category, companyCell];
    const [before] = await withOwner(db => db.$queryRawUnsafe<Array<{
      organisation: string; synced: string | null; entity: boolean; policy: boolean;
      applicability: string | null; reason: string | null;
    }>>(`SELECT s.organisation_id AS organisation, d.synced_at::text AS synced,
      e.declaration_id IS NOT NULL AS entity, p.declaration_id IS NOT NULL AS policy, c.applicability, c.reason
      FROM subsidiaries s LEFT JOIN boundary_declarations d ON d.organisation_id = s.organisation_id AND d.reporting_year = $2
      LEFT JOIN boundary_declaration_entities e ON e.declaration_id = d.id AND e.subsidiary_id = s.id AND e.location_key = $4::uuid
      LEFT JOIN boundary_declaration_policies p ON p.declaration_id = d.id AND p.subsidiary_id = s.id AND p.category = $3
      LEFT JOIN boundary_declaration_cells c ON c.declaration_id = d.id AND c.subsidiary_id = s.id AND c.category = $3 AND c.location_key = $4::uuid
      WHERE s.id = $1::uuid`, ...args));
    if (!before) throw new Error('Missing fixture company');
    declarationRestorations.push(async db => {
      const [declaration] = await db.$queryRawUnsafe<Array<{ id: string }>>(
        'SELECT id FROM boundary_declarations WHERE organisation_id=$1::uuid AND reporting_year=$2', before.organisation, year);
      if (!declaration) return;
      const key = [declaration.id, subsidiaryId, category, companyCell];
      const cell = 'WHERE declaration_id=$1::uuid AND subsidiary_id=$2::uuid AND category=$3 AND location_key=$4::uuid';
      if (before.applicability === null) await db.$executeRawUnsafe(`DELETE FROM boundary_declaration_cells ${cell}`, ...key);
      else await db.$executeRawUnsafe(`UPDATE boundary_declaration_cells SET applicability=$5, reason=$6 ${cell}`, ...key, before.applicability, before.reason);
      if (!before.policy) await db.$executeRawUnsafe('DELETE FROM boundary_declaration_policies WHERE declaration_id=$1::uuid AND subsidiary_id=$2::uuid AND category=$3', ...key.slice(0, 3));
      if (!before.entity) await db.$executeRawUnsafe('DELETE FROM boundary_declaration_entities WHERE declaration_id=$1::uuid AND subsidiary_id=$2::uuid AND location_key=$3::uuid', declaration.id, subsidiaryId, companyCell);
      if (before.synced === null) await db.$executeRawUnsafe('DELETE FROM boundary_declarations WHERE id=$1::uuid', declaration.id);
      else await db.$executeRawUnsafe('UPDATE boundary_declarations SET synced_at=$2::timestamptz WHERE id=$1::uuid', declaration.id, before.synced);
    });
    await setTestCategory(request, headers, subsidiaryId, year, category, applicability);
  }
}

/** Set the company cell as its administrator. Disposable companies own their own declaration. */
export async function setTestCategory(request: APIRequestContext, headers: Record<string, string>,
  subsidiaryId: string, year: number, category: InventoryCategory, applicability: 'included' | 'excluded' = 'included') {
  const path = `${API_BASE}/boundary-declarations/${year}/cells`;
  const data = { subsidiaryId, locationId: null, category, applicability };
  let response = await request.put(path, { headers, data });
  expect(response.ok(), await response.text()).toBe(true);
  const result = await response.json();
  if (result.requiresConfirmation) {
    response = await request.put(path, { headers, data: { ...data, confirmAffectedRecords: result.affectedRecords } });
  }
  expect(response.ok(), await response.text()).toBe(true);
  expect((await response.json()).applied).toBe(true);
}

/** The approved TR reference editions shared with the integration suite. */
export async function loadOfficialTrForApproval(): Promise<void> {
  let url = process.env.E2E_FACTOR_LOADER_DATABASE_URL;
  if (!url) {
    const owner = process.env.E2E_OWNER_DATABASE_URL;
    if (!owner) throw new Error('The local E2E database is required.');
    const { factorLoaderUrlFrom, provisionLocalFactorLoaderLogin } = await import('../packages/db/scripts/runtime-role.mjs');
    const password = process.env.E2E_LOCAL_LOADER_PASSWORD;
    if (!password) throw new Error('The local loader credential was not initialized by global setup.');
    await withOwner(db => provisionLocalFactorLoaderLogin(db, owner, password));
    url = factorLoaderUrlFrom(owner, password) as string;
  }
  assertLocalDatabase(url);
  const { PrismaClient } = createRequire(__filename)('../packages/db/generated/client');
  const { loadTrEditions } = await import('../apps/api/test/int/tr-editions');
  await loadTrEditions(new PrismaClient({ datasourceUrl: url }));
}

/** The company-name sentinel of everything `registration.spec.ts` registers. */
export const E2E_REGISTRATION_PREFIX = 'E2E Registration ';

/** What a registration left in the database, read as the owner. */
export interface RegisteredAccount {
  profileId: string;
  organisationId: string;
  role: string;
  jobTitle: string | null;
  language: string;
  legalName: string;
  country: string;
  geographyCode: string;
  reportingCurrency: string;
  /**
   * The home membership's invitation, read from `invitation_issuances` (PR2:
   * the legacy `invitations` table is frozen and takes no new row):
   * `accepted` once the membership is accepted; while a generation is open,
   * `sent` when its delivery sent the email, else `pending` (CI configures no
   * mail transport, so delivery stops at its email step); `closed` when no
   * generation is open and nothing was accepted; null with no generation.
   */
  invitationStatus: 'accepted' | 'sent' | 'pending' | 'closed' | null;
  consents: number;
}

/** The registered account of `email`, or null — the registration's work runs
 *  after the API's 202, so a spec polls this. */
export async function designateRegistrationFixtureAsStaff(profileId: string, organisationName: string) {
  if (!organisationName.startsWith(E2E_REGISTRATION_PREFIX)) throw new Error('Expected an E2E registration fixture');
  const changed = await withOwner(db => db.$executeRawUnsafe(
    `INSERT INTO platform_staff (user_id) SELECT p.id FROM profiles p JOIN organisations o ON p.organisation_id = o.id
      WHERE p.id = $1::uuid AND o.legal_name = $2`, profileId, organisationName,
  ));
  expect(changed).toBe(1);
}

export async function registeredAccount(email: string): Promise<RegisteredAccount | null> {
  const rows = await withOwner((prisma) =>
    prisma.$queryRawUnsafe<RegisteredAccount[]>(
      `SELECT p.id::text AS "profileId", o.id::text AS "organisationId", p.role::text AS role, p.job_title AS "jobTitle",
              p.language, o.legal_name AS "legalName", o.country, o.geography_code AS "geographyCode",
              o.reporting_currency AS "reportingCurrency",
              CASE
                WHEN m.accepted_at IS NOT NULL THEN 'accepted'
                WHEN x.id IS NOT NULL AND x.sent_at IS NOT NULL THEN 'sent'
                WHEN x.id IS NOT NULL THEN 'pending'
                WHEN EXISTS (SELECT 1 FROM invitation_issuances g
                              WHERE g.profile_id = p.id AND g.organisation_id = p.organisation_id) THEN 'closed'
                ELSE NULL
              END AS "invitationStatus",
              (SELECT count(*)::int FROM consents c WHERE c.profile_id = p.id AND c.kind = 'kvkk_registration') AS consents
       FROM profiles p
       JOIN organisations o ON o.id = p.organisation_id
       LEFT JOIN organisation_memberships m ON m.profile_id = p.id AND m.organisation_id = p.organisation_id
       LEFT JOIN invitation_issuances x
              ON x.profile_id = p.id AND x.organisation_id = p.organisation_id AND x.open_key IS NOT NULL
       WHERE p.email = $1`,
      email.toLowerCase(),
    ),
  );
  return rows[0] ?? null;
}

/**
 * The signed-in browser's own Auth session — its user and `session_id` — read
 * from the `sb-tonyai-auth` cookie the web app keeps (one cookie, or chunks
 * `.0`, `.1`…, optionally `base64-` encoded), never a second sign-in.
 */
export async function browserSession(context: BrowserContext): Promise<{ userId: string; sessionId: string }> {
  const chunks = (await context.cookies())
    .filter((c) => c.name === 'sb-tonyai-auth' || c.name.startsWith('sb-tonyai-auth.'))
    .sort((a, b) => Number(a.name.split('.')[1] ?? -1) - Number(b.name.split('.')[1] ?? -1))
    .map((c) => decodeURIComponent(c.value));
  let raw = chunks.join('');
  if (raw.startsWith('base64-')) raw = Buffer.from(raw.slice('base64-'.length), 'base64url').toString('utf8');
  const session = JSON.parse(raw) as { access_token: string; user: { id: string } };
  const claims = JSON.parse(Buffer.from(session.access_token.split('.')[1], 'base64url').toString('utf8')) as { session_id: string };
  return { userId: session.user.id, sessionId: claims.session_id };
}

/** The audit rows of one action about one entity, oldest first, read as the owner (pre-g5-security-hardening). */
export async function auditRowsFor(action: string, entityId: string): Promise<{ userId: string | null; diff: unknown }[]> {
  return withOwner((prisma) =>
    prisma.$queryRawUnsafe<{ userId: string | null; diff: unknown }[]>(
      'SELECT user_id::text AS "userId", diff FROM audit_log WHERE action = $1 AND entity_id = $2 ORDER BY created_at',
      action,
      entityId,
    ),
  );
}

/**
 * The newest invitation generation addressed to `email` (PR2:
 * `invitation_issuances`, one row per generation of one membership), read as
 * the owner: whether it is still open (`open_key` set), its expiry, the
 * generation it replaced, and where its delivery stands. Null with none.
 */
export interface InvitationGeneration {
  id: string;
  profileId: string;
  organisationId: string;
  open: boolean;
  expiresAt: string | null;
  supersedesId: string | null;
  cancelled: boolean;
  superseded: boolean;
  used: boolean;
  sent: boolean;
  lastErrorStep: string | null;
  hasLink: boolean;
}

export async function latestInvitation(email: string, organisationId?: string): Promise<InvitationGeneration | null> {
  const rows = await withOwner((prisma) =>
    prisma.$queryRawUnsafe<InvitationGeneration[]>(
      `SELECT id::text AS id, profile_id::text AS "profileId", organisation_id::text AS "organisationId",
              (open_key IS NOT NULL) AS open, to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "expiresAt",
              supersedes_id::text AS "supersedesId", (cancelled_at IS NOT NULL) AS cancelled,
              (superseded_at IS NOT NULL) AS superseded, (used_at IS NOT NULL) AS used,
              (sent_at IS NOT NULL) AS sent, last_error_step AS "lastErrorStep", (verifier_digest IS NOT NULL) AS "hasLink"
       FROM invitation_issuances
       WHERE lower(recipient_email) = $1 AND ($2::uuid IS NULL OR organisation_id = $2::uuid)
       ORDER BY issued_at DESC, created_at DESC
       LIMIT 1`,
      email.toLowerCase(),
      organisationId ?? null,
    ),
  );
  return rows[0] ?? null;
}

/** Whether `secret` is the link of a generation that is open now (its SHA-256 is the stored verifier). */
async function invitationLinkIsOpen(secret: string): Promise<boolean> {
  const digest = createHash('sha256').update(secret, 'utf8').digest('hex');
  const rows = await withOwner((prisma) =>
    prisma.$queryRawUnsafe<{ open: boolean }[]>(
      `SELECT (open_key IS NOT NULL) AS open FROM invitation_issuances WHERE verifier_digest = $1`,
      digest,
    ),
  );
  return rows[0]?.open === true;
}

/** How many organisations carry exactly this legal name, read as the owner. */
export async function organisationsNamed(legalName: string): Promise<number> {
  const rows = await withOwner((prisma) =>
    prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM organisations WHERE legal_name = $1`, legalName),
  );
  return rows[0].n;
}

/** The invitation link in an email body: `${APP_URL}/invitation#token=<43 base64url characters>` (PR2). */
const INVITATION_LINK = /https?:\/\/[^\s"'<>]+?(\/invitation#token=([A-Za-z0-9_-]{43}))(?![A-Za-z0-9_-])/g;

/**
 * A working invitation link for an invited address, as a path on the web app
 * (`/invitation#token=…`, PR2 items 19 and 22). Only the secret's SHA-256 is
 * stored (`invitation_issuances.verifier_digest`), so the link exists only in
 * the email. Where the stack runs its mail catcher (mailpit, local) the link
 * is read from the NEWEST email to the address whose link is open now — an
 * earlier run's email, or one a resend superseded, is passed over — and a
 * catcher that answers but holds no such email FAILS: a broken delivery must
 * not pass on a link made behind its back.
 *
 * Only where no catcher answers at all (CI starts none and configures no
 * SMTP, so delivery stops at its email step with `mail_not_configured`) is a
 * link minted here: after the delivery has stopped at that step — its Auth
 * step, which makes a new account's Auth user, has run — a fresh secret's
 * digest is written on the open generation as the owner, exactly what a sent
 * email's delivery writes. The email's wording is the integration suite's to
 * prove.
 */
export async function registrationInvitePath(request: APIRequestContext, email: string): Promise<{ path: string; from: 'email' | 'minted' }> {
  const { url } = supabaseEnv();
  assertLocalTarget(url);
  // The local stack's mail catcher; a stack started on other ports (an
  // isolated `supabase start --workdir`) names its own with E2E_MAILPIT_URL.
  const mailpit = process.env.E2E_MAILPIT_URL ?? `${new URL(url).protocol}//${new URL(url).hostname}:54324`;
  const deadline = Date.now() + 20_000;
  let catcher = false;
  let seen = 'no email arrived';
  while (Date.now() < deadline) {
    let res;
    try {
      res = await request.get(`${mailpit}/api/v1/search`, { params: { query: `to:"${email.toLowerCase()}"` }, timeout: 2_000 });
    } catch {
      // Nothing listens there. Once a catcher has answered, a lost connection
      // is a failure to read it, not its absence.
      if (!catcher) break;
      seen = 'the mail catcher stopped answering';
      await new Promise((r) => setTimeout(r, 250));
      continue;
    }
    catcher = true;
    if (!res.ok()) {
      seen = `the mail catcher answered ${res.status()}`;
    } else {
      // Newest first: the link of the generation open now is in the latest
      // email that carries one (its digest is written just after it is sent).
      const found = (await res.json()) as { messages?: { ID: string }[] };
      const ids = (found.messages ?? []).slice(0, 10).map((m) => m.ID);
      if (ids.length > 0) seen = 'no email to the address carries an open invitation link';
      for (const id of ids) {
        const message = (await (await request.get(`${mailpit}/api/v1/message/${id}`)).json()) as { Text?: string; HTML?: string };
        const body = `${message.Text ?? ''}\n${message.HTML ?? ''}`;
        const links = [...body.matchAll(INVITATION_LINK)];
        if (links.length === 0) continue;
        const [, path, secret] = links[0];
        if (await invitationLinkIsOpen(secret)) return { path, from: 'email' };
      }
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  if (catcher) throw new Error(`the invitation email for ${email} was not delivered to the mail catcher: ${seen}`);
  // No catcher (CI): wait until the delivery of the open generation stopped,
  // then give that generation a link of our own.
  let open: InvitationGeneration | null = null;
  await expect
    .poll(
      async () => {
        open = await latestInvitation(email);
        return open && open.open ? (open.hasLink ? 'link' : open.lastErrorStep ?? (open.sent ? 'sent' : 'running')) : 'none';
      },
      { timeout: 15_000, message: `the API never finished delivering the invitation for ${email}` },
    )
    .not.toMatch(/^(running|none)$/);
  const generation = open as InvitationGeneration | null;
  if (!generation || generation.lastErrorStep !== 'email' || generation.hasLink) {
    throw new Error(
      `no mail catcher answers, and the invitation for ${email} cannot be given a link here ` +
        `(delivery: ${generation ? generation.lastErrorStep ?? (generation.sent ? 'sent elsewhere' : 'running') : 'nothing open'})`,
    );
  }
  const secret = randomBytes(32).toString('base64url');
  const digest = createHash('sha256').update(secret, 'utf8').digest('hex');
  const written = await withOwner((prisma) =>
    prisma.$executeRawUnsafe(
      `UPDATE invitation_issuances SET verifier_digest = $2
        WHERE id = $1::uuid AND open_key IS NOT NULL AND expiry_basis = 'issuance' AND verifier_digest IS NULL`,
      generation.id,
      digest,
    ),
  );
  if (written !== 1) throw new Error(`the open invitation for ${email} changed while its link was made`);
  return { path: `/invitation#token=${secret}`, from: 'minted' };
}

/**
 * Follows an invitation link as a NEW account (PR2): the page sends nothing
 * on load; Continue opens the link, signs the person in through its handoff
 * and leads to choosing a password. Ends once the password is submitted; the
 * caller waits for where the app goes next.
 */
export async function acceptInvitationAsNewAccount(page: Page, path: string, password: string): Promise<void> {
  await page.goto(path);
  await page.getByTestId('invitation-continue').click();
  await page.waitForURL('**/auth/set-password**');
  expect(new URL(page.url()).searchParams.get('flow')).toBe('invite');
  await page.locator('#new-password').fill(password);
  await page.locator('#repeat-password').fill(password);
  await page.getByRole('button', { name: enAuth.setPassword.submit, exact: true }).click();
}

/**
 * Removes every organisation `registration.spec.ts` registered, this run's or
 * an aborted one's: its Auth users (the admin API), then — as the owner, the
 * only login that may — its audit rows, profiles and the organisation itself.
 * Only rows under the `E2E Registration ` sentinel.
 */
export async function cleanupE2ERegistrations(request: APIRequestContext): Promise<void> {
  const { url } = supabaseEnv();
  assertLocalTarget(url);
  const service = process.env.E2E_SUPABASE_SERVICE_KEY;
  if (!service) throw new Error('E2E_SUPABASE_SERVICE_KEY not set (see playwright.config.ts env loader).');
  const like = `${E2E_REGISTRATION_PREFIX}%`;
  // A stopped staff-lifecycle test can leave its synthetic organisation archived.
  // Restore via its own fixture staff account before cleaning the registration.
  await withOwner(db => db.$queryRawUnsafe(
    `SELECT public.set_organisation_archive(e.actor_id, o.id, false)::text
       FROM organisations o JOIN platform_organisation_events e ON e.organisation_id = o.id AND e.action = 'create'
       JOIN platform_staff staff ON staff.user_id = e.actor_id
       JOIN profiles p ON p.id = staff.user_id JOIN organisations home ON home.id = p.organisation_id
      WHERE o.archived_at IS NOT NULL AND o.legal_name LIKE $1 AND home.legal_name LIKE $1`, like,
  ));
  const profiles = await withOwner((prisma) =>
    prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT p.id::text AS id FROM profiles p JOIN organisations o ON o.id = p.organisation_id WHERE o.legal_name LIKE $1`,
      like,
    ),
  );
  const errors: (string | null)[] = [];
  for (const { id } of profiles) {
    const res = await request.delete(`${url}/auth/v1/admin/users/${id}`, { headers: { apikey: service, Authorization: `Bearer ${service}` } });
    // 404: the Auth user was never created (a delivery that stopped first).
    errors.push(res.ok() || res.status() === 404 ? null : `${res.status()} deleting Auth user ${id}`);
  }
  try {
    await withOwner((prisma) =>
      prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`DELETE FROM audit_log WHERE organisation_id IN (SELECT id FROM organisations WHERE legal_name LIKE $1)`, like);
        await tx.$executeRawUnsafe(`DELETE FROM profiles WHERE organisation_id IN (SELECT id FROM organisations WHERE legal_name LIKE $1)`, like);
        await tx.$executeRawUnsafe(`DELETE FROM organisations WHERE legal_name LIKE $1`, like);
      }),
    );
  } catch (e) {
    errors.push(`registration owner delete failed — ${(e as Error).message}`);
  }
  reportCleanup(errors);
}

/** The address prefix of every account a spec invites into the seed organisation. */
export const E2E_INVITED_PREFIX = 'e2e-invited-';

/**
 * Removes every account a spec invited into the seed organisation (address
 * `e2e-invited-…@tonyai.local`), this run's or an aborted one's: its Auth user
 * (the admin API; its id is the profile's), then its profile as the owner,
 * which takes its grants and invitation with it. The audit rows that record
 * the invitation stay: the trail is append-only, and they hold no address.
 */
export async function removeE2EInvitedAccounts(request: APIRequestContext): Promise<void> {
  const { url } = supabaseEnv();
  assertLocalTarget(url);
  const service = process.env.E2E_SUPABASE_SERVICE_KEY;
  if (!service) throw new Error('E2E_SUPABASE_SERVICE_KEY not set (see playwright.config.ts env loader).');
  const like = `${E2E_INVITED_PREFIX}%@tonyai.local`;
  const profiles = await withOwner((prisma) =>
    prisma.$queryRawUnsafe<{ id: string }[]>(`SELECT id::text AS id FROM profiles WHERE email LIKE $1`, like),
  );
  const errors: (string | null)[] = [];
  for (const { id } of profiles) {
    const res = await request.delete(`${url}/auth/v1/admin/users/${id}`, { headers: { apikey: service, Authorization: `Bearer ${service}` } });
    errors.push(res.ok() || res.status() === 404 ? null : `${res.status()} deleting Auth user ${id}`);
  }
  try {
    await withOwner((prisma) => prisma.$executeRawUnsafe(`DELETE FROM profiles WHERE email LIKE $1`, like));
  } catch (e) {
    errors.push(`invited account owner delete failed — ${(e as Error).message}`);
  }
  reportCleanup(errors);
}

/**
 * Delete via PostgREST and RETURN the failure rather than throwing it, so the
 * caller can run every delete before reporting (see `reportCleanup`).
 *
 * The return type said `void` while the body returned `null` or a message. The
 * runtime was right and the annotation was the lie, but it was a lie with teeth:
 * it told every reader that these calls produce nothing, which is an invitation
 * to "simplify" the returns away and silently turn `reportCleanup` into a
 * no-op — a teardown that reports success no matter what it failed to delete.
 * Nothing caught it because `e2e/` was outside every tsconfig until now.
 */
async function del(
  request: APIRequestContext,
  url: string,
  headers: Record<string, string>,
): Promise<string | null> {
  const res = await request.delete(url, { headers });
  if (res.ok()) return null;
  return `${res.status()} on ${url.split('/rest/v1/')[1]} — ${await res.text()}`;
}

/** Run every delete, THEN report. Failing fast on the first one skipped the
 *  rest, which is the leak the check was added to prevent. */
function reportCleanup(errors: (string | null)[]): void {
  const failed = errors.filter(Boolean);
  if (failed.length) throw new Error(`E2E cleanup failed: ${failed.join(' | ')}`);
}

/**
 * The import batches the records matching a PostgREST filter on
 * `activity_records` came from. Read BEFORE the records go, like evidence
 * paths: afterwards nothing links the batch to the run that made it.
 */
async function importBatchIdsFor(request: APIRequestContext, filter: string): Promise<string[]> {
  const { url } = supabaseEnv();
  const service = process.env.E2E_SUPABASE_SERVICE_KEY as string;
  const res = await request.get(
    `${url}/rest/v1/activity_records?select=import_batch_id&import_batch_id=not.is.null&${filter}`,
    { headers: { apikey: service, Authorization: `Bearer ${service}` } },
  );
  if (!res.ok()) {
    throw new Error(`E2E cleanup could not list import batches: ${res.status()} ${await res.text()}`);
  }
  return [...new Set(((await res.json()) as { import_batch_id: string }[]).map((r) => r.import_batch_id))];
}

/**
 * Delete the given batches that NO record points at any more, with their
 * source files. Only batches this run's records came from are candidates, and
 * one still holding a record — a real one, say — is left alone.
 */
async function removeEmptiedImportBatches(
  request: APIRequestContext,
  batchIds: string[],
): Promise<(string | null)[]> {
  if (batchIds.length === 0) return [];
  const { url } = supabaseEnv();
  const service = process.env.E2E_SUPABASE_SERVICE_KEY as string;
  const headers = { apikey: service, Authorization: `Bearer ${service}` };
  const list = batchIds.map((id) => `"${id}"`).join(',');
  const res = await request.get(
    `${url}/rest/v1/import_batches?select=id,storage_path,activity_records(id)&id=in.(${list})`,
    { headers },
  );
  if (!res.ok()) return [`${res.status()} listing import batches — ${await res.text()}`];
  const emptied = ((await res.json()) as {
    id: string;
    storage_path: string | null;
    activity_records: unknown[];
  }[]).filter((b) => b.activity_records.length === 0);
  if (emptied.length === 0) return [];
  const paths = emptied.map((b) => b.storage_path).filter((p): p is string => !!p);
  const files =
    paths.length === 0
      ? null
      : await (async () => {
          const r = await request.delete(`${url}/storage/v1/object/import-sources`, {
            headers: { ...headers, 'Content-Type': 'application/json' },
            data: { prefixes: paths },
          });
          return r.ok() ? null : `${r.status()} removing import source files — ${await r.text()}`;
        })();
  const ids = emptied.map((b) => `"${b.id}"`).join(',');
  return [
    files,
    await del(request, `${url}/rest/v1/import_batches?id=in.(${ids})`, { ...headers, Prefer: 'return=minimal' }),
  ];
}

interface EvidenceFile {
  id: string;
  storage_path: string;
}

/**
 * The evidence files matching a PostgREST query on `evidence` — linked to
 * records through `activity_record_evidence`, or owned by a subsidiary.
 *
 * Collected BEFORE the records or subsidiaries are deleted, because after that
 * nothing says which files they held. Teardown once left the files behind
 * forever — every run uploads at least one invoice per committed record, and
 * the local bucket had grown to 1501 objects against 102 rows before anyone
 * counted.
 */
async function evidenceFilesFor(
  request: APIRequestContext,
  /** Full PostgREST query string: the `select` embed AND the filters on it. One
   *  argument rather than two, because the embed and the filter that walks it
   *  have to agree — `activity_record_evidence.x=` only works if the select
   *  joined it. */
  query: string,
): Promise<EvidenceFile[]> {
  const { url } = supabaseEnv();
  const service = process.env.E2E_SUPABASE_SERVICE_KEY as string;
  const res = await request.get(`${url}/rest/v1/evidence?${query}`, {
    headers: { apikey: service, Authorization: `Bearer ${service}` },
  });
  if (!res.ok()) {
    throw new Error(`E2E cleanup could not list evidence files: ${res.status()} ${await res.text()}`);
  }
  return ((await res.json()) as EvidenceFile[]).map(({ id, storage_path }) => ({ id, storage_path }));
}

/**
 * Delete those of `files` that no record links to any more — objects, then
 * rows. Called AFTER the records went: since WP8 PR7 a file belongs to a
 * subsidiary and a record delete takes only its LINKS, so the rows would
 * outlive the records, while a file another record still holds must stay.
 */
async function removeUnlinkedEvidence(
  request: APIRequestContext,
  files: EvidenceFile[],
): Promise<(string | null)[]> {
  if (files.length === 0) return [];
  const { url } = supabaseEnv();
  const service = process.env.E2E_SUPABASE_SERVICE_KEY as string;
  const headers = { apikey: service, Authorization: `Bearer ${service}`, Prefer: 'return=minimal' };
  const failures: (string | null)[] = [];
  // In chunks: every id rides in the URL (~43 bytes each once encoded), and a
  // quarterly sweep can hold a few hundred files — past an 8 KB URL limit the
  // teardown itself would throw.
  const CHUNK = 100;
  for (let i = 0; i < files.length; i += CHUNK) {
    const ids = files.slice(i, i + CHUNK).map((f) => `"${f.id}"`).join(',');
    const res = await request.get(
      `${url}/rest/v1/evidence?select=id,storage_path,activity_record_evidence(evidence_id)` +
        `&id=in.(${ids})&activity_record_evidence=is.null`,
      { headers: { apikey: service, Authorization: `Bearer ${service}` } },
    );
    if (!res.ok()) {
      failures.push(`${res.status()} listing unlinked evidence — ${await res.text()}`);
      continue;
    }
    const unlinked = (await res.json()) as EvidenceFile[];
    if (unlinked.length === 0) continue;
    failures.push(
      await removeEvidenceObjects(request, unlinked.map((f) => f.storage_path)),
      await del(
        request,
        `${url}/rest/v1/evidence?id=in.(${unlinked.map((f) => `"${f.id}"`).join(',')})`,
        headers,
      ),
    );
  }
  return failures;
}

/**
 * Delete storage objects by key. Returns a failure string in the same shape as
 * `del`, so it can join a `reportCleanup` batch.
 */
async function removeEvidenceObjects(
  request: APIRequestContext,
  paths: string[],
): Promise<string | null> {
  if (paths.length === 0) return null;
  const { url } = supabaseEnv();
  const service = process.env.E2E_SUPABASE_SERVICE_KEY as string;
  const res = await request.delete(`${url}/storage/v1/object/evidence`, {
    headers: {
      apikey: service,
      Authorization: `Bearer ${service}`,
      'Content-Type': 'application/json',
    },
    data: { prefixes: paths },
  });
  if (res.ok()) return null;
  return `${res.status()} removing ${paths.length} evidence object(s) — ${await res.text()}`;
}

export async function cleanupQuarterly(request: APIRequestContext): Promise<void> {
  const { url } = supabaseEnv();
  assertLocalTarget(url);
  const service = process.env.E2E_SUPABASE_SERVICE_KEY;
  if (!service) throw new Error('E2E_SUPABASE_SERVICE_KEY not set (see playwright.config.ts env loader).');
  const headers = { apikey: service, Authorization: `Bearer ${service}`, Prefer: 'return=minimal' };
  // Locks first (independent), then records (their evidence LINKS cascade in
  // the DB), then the files no record holds any more.
  // Scoped by YEAR as well as period. Filtering on period alone was survivable
  // while the UI offered two years; DE-9 opened it to twelve, so an unscoped
  // wipe would destroy a UAT tester's quarterly data in any of them — with the
  // service-role key, which bypasses RLS and therefore every tenant boundary.
  const scope = `reporting_period=eq.${E2E_PERIOD}&reporting_year=eq.${E2E_YEAR}`;
  // The files are read BEFORE the records go: afterwards nothing says which
  // files they held.
  const files = await evidenceFilesFor(
    request,
    'select=id,storage_path,activity_record_evidence!inner(activity_records!inner(id))' +
      `&activity_record_evidence.activity_records.reporting_period=eq.${E2E_PERIOD}` +
      `&activity_record_evidence.activity_records.reporting_year=eq.${E2E_YEAR}`,
  );
  const batches = await importBatchIdsFor(request, scope);
  reportCleanup([
    await del(request, `${url}/rest/v1/period_locks?${scope}`, headers),
    await deleteRecordsAsOwner({ reportingPeriod: E2E_PERIOD, reportingYear: E2E_YEAR }),
    ...(await removeUnlinkedEvidence(request, files)),
    ...(await removeEmptiedImportBatches(request, batches)),
  ]);
}

/**
 * Remove subsidiaries created by a previous run.
 *
 * `smoke.spec.ts` creates one, edits it and deletes it — and PR 4 widened that
 * window (create → edit → geography confirmation → cancel → save → delete), so
 * an abort now strands a row more often. Nothing else reclaimed them, and a
 * single leftover breaks every spec that asserts an absolute subsidiary count
 * (observed: two failures in `smoke.spec.ts` and two in `targets.spec.ts` from
 * one stray row). The `E2E Test Co` prefix is the sentinel; the seed's five
 * legal names cannot match it.
 */
export async function cleanupE2ESubsidiaries(request: APIRequestContext, subsidiaryId?: string): Promise<void> {
  const { url } = supabaseEnv();
  assertLocalTarget(url);
  // The evidence files are still read and removed with the service key.
  if (!process.env.E2E_SUPABASE_SERVICE_KEY) throw new Error('E2E_SUPABASE_SERVICE_KEY not set (see playwright.config.ts env loader).');
  // Files BEFORE rows: the subsidiary delete cascades to the evidence rows it
  // owns, taking the object keys with them, so this is the last moment they
  // can be read. Not covered by the quarterly sweep — a spec is free to put an
  // E2E subsidiary's record in any period.
  const files = await evidenceFilesFor(
    request,
    'select=id,storage_path,subsidiaries!inner(legal_name)' +
      '&subsidiaries.legal_name=like.E2E%20Test%20Co*' +
      (subsidiaryId ? `&subsidiary_id=eq.${encodeURIComponent(subsidiaryId)}` : ''),
  );
  const e2e = { id: subsidiaryId, legalName: { startsWith: 'E2E Test Co' } };
  reportCleanup([
    await removeEvidenceObjects(request, files.map((f) => f.storage_path)),
    // Records, then the facilities, then the subsidiaries, as the owner
    // (LP4-01: a subsidiary that holds records is deleted by nobody until they
    // are; inc26-group-tree RD9, TA023: nor one with a facility, nor in the
    // transaction that deleted its facilities — each step is its own).
    await deleteRecordsAsOwner({ subsidiary: e2e }),
    await asOwner('locations', (prisma) => prisma.location.deleteMany({ where: { subsidiary: e2e } })),
    await asOwner('subsidiaries', (prisma) => prisma.subsidiary.deleteMany({ where: e2e })),
  ]);
}

/**
 * Remove locations left by a previous run.
 *
 * Subsidiaries and targets had sentinels; locations had none, so a run that died
 * between creating one and its `finally` stranded it permanently — surviving
 * re-seeds, shifting the location count the UAT testers see, and invisible to
 * every spec, since nothing asserts an absolute location total.
 */
export async function cleanupE2ELocations(_request: APIRequestContext): Promise<void> {
  const { url } = supabaseEnv();
  assertLocalTarget(url);
  const e2e = { name: { startsWith: 'E2E ' } };
  reportCleanup([
    // A site's key is RESTRICT (LP4-01): its records go first — before, the
    // delete silently re-filed them at company level.
    await deleteRecordsAsOwner({ location: e2e }),
    await asOwner('locations', (prisma) => prisma.location.deleteMany({ where: e2e })),
  ]);
}

/**
 * Targets/denominators aren't period-scoped, so the quarterly wipe can't reach
 * them. E2E rows use the `E2E-` name/unit sentinel; this deletes exactly those
 * (service-role), leaving the seed's demo targets/denominators intact.
 */
export async function cleanupE2ETargets(request: APIRequestContext): Promise<void> {
  const { url } = supabaseEnv();
  assertLocalTarget(url);
  const service = process.env.E2E_SUPABASE_SERVICE_KEY;
  if (!service) throw new Error('E2E_SUPABASE_SERVICE_KEY not set (see playwright.config.ts env loader).');
  const headers = { apikey: service, Authorization: `Bearer ${service}`, Prefer: 'return=minimal' };
  reportCleanup([
    await del(request, `${url}/rest/v1/targets?name=like.E2E-*`, headers),
    await del(request, `${url}/rest/v1/subsidiary_denominators?unit=like.E2E-*`, headers),
  ]);
}

/**
 * Back-date a record's `created_at` without touching `submitted_at`.
 *
 * The two fields are seconds apart for anything a test creates, so the Waiting
 * column reads the same whichever one it counts from — which means an
 * assertion on a freshly submitted record cannot tell a correct implementation
 * from one that quietly fell back to `created_at`. Pulling `created_at` a month
 * into the past manufactures the January-draft/June-submit case the column
 * exists for, and makes the two answers differ by 30 days.
 *
 * Service-role and direct to PostgREST on purpose: the API has no endpoint for
 * this, and it must not grow one — a client that can set its own timestamps can
 * forge a submission time.
 */
export async function backdateCreatedAt(
  request: APIRequestContext,
  recordId: string,
  days: number,
): Promise<void> {
  const { url } = supabaseEnv();
  assertLocalTarget(url);
  const service = process.env.E2E_SUPABASE_SERVICE_KEY;
  if (!service) throw new Error('E2E_SUPABASE_SERVICE_KEY not set (see playwright.config.ts env loader).');
  const when = new Date(Date.now() - days * 86_400_000).toISOString();
  const res = await request.patch(`${url}/rest/v1/activity_records?id=eq.${recordId}`, {
    headers: {
      apikey: service,
      Authorization: `Bearer ${service}`,
      'Content-Type': 'application/json',
      Prefer: 'return=minimal',
    },
    data: { created_at: when },
  });
  if (!res.ok()) {
    throw new Error(`backdateCreatedAt failed: ${res.status()} ${await res.text()}`);
  }
}

// ---------------------------------------------------------------------------
// WP8 — bulk upload and bulk submit
// ---------------------------------------------------------------------------

/**
 * The category a bulk-submit E2E can actually use, and why it needs a fixture.
 *
 * Every category the seeded factor library covers — Electricity, Natural Gas,
 * Fuel — is evidence-required, and so is Water, the one factorless category the
 * calc engine will record. So on a seeded database the set of rows that can be
 * IMPORTED and the set that can be BULK-SUBMITTED are disjoint, and the panel's
 * submit button never renders. `seedE2EFactor` opens a lane: one factor row for
 * a non-evidence category, labelled unmistakably as a fixture.
 */
export const E2E_BULK_CATEGORY = 'Waste';
export const E2E_BULK_UNIT = 'tonnes';

/**
 * The version string, chosen so it does not shadow a real factor.
 *
 * `findFactor` orders by `version DESC` and takes the first row, so a version
 * that sorts ABOVE a real one (`E2E-…` beats `2026.1` lexically) would silently
 * take precedence the day someone seeds a genuine Waste factor. Leading zeroes
 * put this below every plausible real version instead — measured against the
 * database's own collation, not assumed: below `2026.1`, `2025.1`, `AR6`,
 * `DEFRA-2024` and `v1`, under `en_US.UTF-8`, `C` and ICU alike.
 *
 * Not a guarantee, and it should not be read as one: `'0.1'` sorts BELOW this
 * string, and the resolver's lexicographic ordering is already recorded as
 * unsafe (`"2024.2" > "2024.10"`). The controls that actually hold are the
 * reserved `0000-` prefix (documented beside the factor table in
 * `packages/db/prisma/seed.ts`), the teardown, and the fact that every field of
 * the row says it is a fixture. The ordering is a fourth line of defence, not
 * the first.
 */
export const E2E_FACTOR_VERSION = '0000-E2E-FIXTURE';
/** The closed registry's test-fixture publisher; the database refuses any other name. */
export const E2E_FIXTURE_PUBLISHER = INTERNAL_FACTOR_PUBLISHERS.fixture;

/**
 * A fixture release holding one factor row per geography for a
 * non-evidence category, so a bulk submit has something to submit.
 *
 * **This is not an emission factor.** Its value is arithmetically convenient
 * and cites no source, and every field says so — the release is `fixture`
 * (ranked below any placeholder, calculated only where the API runs with
 * `ALLOW_PLACEHOLDER_FACTORS=true`), and `source`, `methodology` and the
 * edition all name it as a test fixture. CLAUDE.md forbids inventing factor
 * values precisely because a number that looks authoritative becomes one; the
 * defence here is not the number but the labelling, plus a status that cannot
 * outrank a sourced factor and a teardown that removes it.
 *
 * Insert-if-absent, failing on divergence (LP3-03): the factor tables are
 * append-only, so a release already present must be this one, never "merged".
 * Loaded through the owner (LP4-02: the service role writes nothing in the
 * library), whole, in one transaction — the release, its rows, its seal: the
 * database refuses a commit that leaves a release unsealed, and a sealed one
 * takes no row, so a present release missing a row is a stale database.
 */
export async function seedE2EFactor(_request: APIRequestContext): Promise<void> {
  const wanted = ['TR', 'UK', 'EU'].map((geographyCode) => ({
    category: E2E_BULK_CATEGORY,
    // Waste has no activity types: its lookup is `unspecified`, which only a
    // non-authoritative release may carry.
    activityType: 'unspecified',
    gas: 'CO2e',
    gasCoverage: 'all_ghg',
    geographyCode,
    reportingYear: E2E_YEAR,
    dataYear: E2E_YEAR,
    scope: 3,
    scope2Method: 'not_applicable',
    calorificBasis: 'not_applicable',
    // Per kg — a factor is quoted per ONE base unit of its family, and mass's
    // is kg (LP3-03); the rows are entered in tonnes and normalised ×1000
    // first. 0.007 per kg is the 7 per tonne the suite always used, so
    // 12 t -> 12,000 kg -> 84 kg -> 0.084 t still keeps both the definitional
    // step and the factor multiply observable. Its magnitude is no safeguard —
    // 7 kg per tonne is close to real composting factors — the labelling is: a
    // `fixture` release, and a source and methodology that say so.
    factorValue: 0.007,
    // Display-only — printed verbatim into the record drawer and the PDF
    // appendix; `normalized_unit` is the one the calculator matches on.
    factorUnit: 'kgCO2e/kg',
    normalizedUnit: 'kg',
    methodology: 'E2E fixture — not a methodology',
    source: 'E2E FIXTURE — not a real emission factor, not for reporting',
  }));
  await withOwner(async (owner) => {
    const [release] = await owner.$queryRawUnsafe<Array<{ id: string; status: string }>>(
      'SELECT id::text, status FROM factor_releases WHERE publisher = $1 AND edition = $2',
      E2E_FIXTURE_PUBLISHER,
      E2E_FACTOR_VERSION,
    );
    if (release) {
      if (release.status !== 'fixture') {
        throw new Error(`The e2e fixture release exists with status ${release.status} — reset the database.`);
      }
      const stored = await owner.$queryRawUnsafe<Array<{ geography_code: string; factor_value: number; normalized_unit: string; scope: number }>>(
        'SELECT geography_code, factor_value, normalized_unit, scope FROM emission_factors WHERE release_id = $1::uuid',
        release.id,
      );
      for (const w of wanted) {
        const row = stored.find((r) => r.geography_code === w.geographyCode);
        if (!row || row.factor_value !== w.factorValue || row.normalized_unit !== w.normalizedUnit || row.scope !== w.scope) {
          throw new Error(`The e2e fixture factor for ${w.geographyCode} is missing or differs from the suite's — reset the database.`);
        }
      }
      return;
    }
    await owner.$transaction(async (tx) => {
      const id = randomUUID();
      // Above every ordinal the publisher already has — the database refuses
      // any other (an interrupted integration run can leave a fixture release
      // of its own behind until the next `pnpm db:seed` sweeps it).
      await tx.$executeRawUnsafe(
        `INSERT INTO factor_releases (id, publisher, title, edition, ordinal, status, notes)
         SELECT $1::uuid, $2, 'End-to-end test fixture factors', $3, COALESCE(max(ordinal), 0) + 1, 'fixture',
                'Written by the e2e suite and deleted by its teardown. Not a source.'
           FROM factor_releases WHERE publisher = $2`,
        id,
        E2E_FIXTURE_PUBLISHER,
        E2E_FACTOR_VERSION,
      );
      // One statement, so the library's record shows one load of rows.
      const columns = (w: (typeof wanted)[number]) => [
        w.category, w.activityType, w.gas, w.gasCoverage, w.geographyCode, w.reportingYear, w.dataYear, w.scope,
        w.scope2Method, w.calorificBasis, w.factorValue, w.factorUnit, w.normalizedUnit, w.methodology, w.source,
      ];
      const width = columns(wanted[0]).length;
      const rows = wanted.map(
        (_, r) => `(gen_random_uuid(), $1::uuid, ${Array.from({ length: width }, (_c, c) => `$${3 + r * width + c}`).join(', ')}, $2, now())`,
      );
      await tx.$executeRawUnsafe(
        `INSERT INTO emission_factors (id, release_id, category, activity_type, gas, gas_coverage, geography_code, reporting_year,
           data_year, scope, scope2_method, calorific_basis, factor_value, factor_unit, normalized_unit, methodology, source, version, updated_at)
         VALUES ${rows.join(', ')}`,
        id,
        E2E_FACTOR_VERSION,
        ...wanted.flatMap(columns),
      );
      // The database's clock replaces the value given.
      await tx.$executeRawUnsafe('UPDATE factor_releases SET sealed_at = now() WHERE id = $1::uuid', id);
    });
  });
}

/**
 * Remove the fixture release and its factors — the one release the
 * append-only triggers let anyone delete — through the owner (LP4-02).
 * Factors first: the release key RESTRICTs.
 */
export async function cleanupE2EFactors(_request: APIRequestContext): Promise<void> {
  await withOwner((owner) =>
    owner.$transaction(async (tx) => {
      const releases = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT id::text FROM factor_releases WHERE status = 'fixture' AND publisher = $1 AND edition = $2`,
        E2E_FIXTURE_PUBLISHER,
        E2E_FACTOR_VERSION,
      );
      for (const { id } of releases) {
        await tx.$executeRawUnsafe('DELETE FROM emission_factors WHERE release_id = $1::uuid', id);
        await tx.$executeRawUnsafe('DELETE FROM unit_conversions WHERE release_id = $1::uuid', id);
        await tx.$executeRawUnsafe('DELETE FROM factor_releases WHERE id = $1::uuid', id);
      }
    }),
  );
}

/**
 * LP4-02 PR4: a TR fixture release for the Data Entry input forms — natural
 * gas (a net kWh factor, an Sm³ conversion, reference NCV and GCV), one
 * refrigerant with a default and an alternative leak rate, one vehicle mode and
 * gas-network leakage — for `E2E_TR_INPUTS_YEAR`, which neither the seed's
 * placeholder library nor the authoritative TR releases (2024–2026, LP4-02 PR5)
 * cover in TR, so these rows are the path the engine takes: a fixture ranks
 * below both.
 *
 * **None of these numbers is a factor or a parameter.** They are round values
 * chosen to make each flow's arithmetic checkable by hand, deliberately unlike
 * the TR package's (a reference NCV of 9,000, not 8,250), and every row, the
 * release and its notes say they are a test fixture. Loaded through the owner,
 * whole and sealed in one transaction, like `seedE2EFactor`; removed by
 * `cleanupTrInputsFixture` (and swept by `pnpm db:seed` if a run is cut short).
 */
export const E2E_TR_INPUTS_EDITION = '0000-E2E-TR-INPUTS';
export const E2E_TR_INPUTS_YEAR = 2023;
const TR_INPUTS_SOURCE = 'E2E FIXTURE — not a real emission factor or parameter, not for reporting';
/** The fixture's reference NCV and GCV, kcal/Sm³, and its rates, as the specs read them back. */
export const E2E_TR_INPUTS = {
  referenceNcv: 9000,
  referenceGcv: 10000,
  billedGcvMin: 5000,
  billedGcvMax: 20000,
  gasFactor: 0.2,
  refrigerant: 'R-410A',
  refrigerantFactor: 1000,
  /** A second gas, so one site and year can hold two refrigerant records that
   *  differ only by gas (`review-shows-gas.spec.ts`). */
  secondRefrigerant: 'R-32',
  secondRefrigerantFactor: 500,
  splitDefaultRate: 0.05,
  splitAlternativeRate: 0.5,
  mode: 'on_road_diesel',
  modeFactor: 3,
  leakageFactor: 20,
  /** Marine gas oil per kg (UAT2 BUG-R2-11): a round 2, not the IPCC edition's 3.2179. */
  marineGasOil: 'marine_gas_oil',
  marineGasOilFactor: 2,
  /** Fire Suppression (UAT round 4, BUG-12): round values, unlike the fire edition's. */
  fireGas: 'CO2',
  fireGasFactor: 10,
  /** The dry powder or foam option, priced by a zero row as the fire edition prices it. */
  fireNoGas: 'dry_powder_or_foam',
  fireExtinguisherRate: 0.1,
  fireSystemRate: 0.2,
  fireBreakerRate: 0.01,
} as const;

export async function seedTrInputsFixture(): Promise<void> {
  await cleanupTrInputsFixture();
  const year = E2E_TR_INPUTS_YEAR;
  await writeTrInputsFixture(year, E2E_TR_INPUTS_EDITION);
}

const annualInputs = '0000-E2E-ANNUAL-' + randomUUID();
export async function seedDashboardTrInputs2025() {
  await writeTrInputsFixture(2025, annualInputs);
}

export async function cleanupDashboardTrInputs2025() {
  await removeTrInputsFixture(annualInputs);
}

async function writeTrInputsFixture(year: number, edition: string) {
  const f = E2E_TR_INPUTS;
  const factors = [
    ['Natural Gas', 'natural_gas', 'net', f.gasFactor, 'kgCO2e/kWh', 'kWh'],
    ['Refrigerants', f.refrigerant, 'not_applicable', f.refrigerantFactor, 'kgCO2e/kg', 'kg'],
    ['Refrigerants', f.secondRefrigerant, 'not_applicable', f.secondRefrigerantFactor, 'kgCO2e/kg', 'kg'],
    ['Mobile Combustion', f.mode, 'not_applicable', f.modeFactor, 'kgCO2e/litre', 'litres'],
    ['Mobile Combustion', f.marineGasOil, 'not_applicable', f.marineGasOilFactor, 'kgCO2e/kg', 'kg'],
    [
      'Fugitive Gas',
      'gas_network_leakage',
      'not_applicable',
      f.leakageFactor,
      'kgCO2e/Sm3',
      'standard_cubic_metres',
    ],
    ['Fire Suppression', f.fireGas, 'not_applicable', f.fireGasFactor, 'kgCO2e/kg', 'kg'],
    ['Fire Suppression', f.fireNoGas, 'not_applicable', 0, 'kgCO2e/kg', 'kg'],
  ] as const;
  await withOwner((owner) =>
    owner.$transaction(async (tx) => {
      const id = randomUUID();
      await tx.$executeRawUnsafe(
        `INSERT INTO factor_releases (id, publisher, title, edition, ordinal, status, notes)
         SELECT $1::uuid, $2, 'End-to-end test fixture: TR record inputs', $3, COALESCE(max(ordinal), 0) + 1, 'fixture',
                'Written by the e2e suite and deleted by its teardown. Not a source.'
           FROM factor_releases WHERE publisher = $2`,
        id,
        E2E_FIXTURE_PUBLISHER,
        edition,
      );
      for (const [category, activityType, basis, value, factorUnit, normalizedUnit] of factors) {
        if (edition === annualInputs && category === 'Mobile Combustion') continue;
        await tx.$executeRawUnsafe(
          `INSERT INTO emission_factors (id, release_id, category, activity_type, gas, gas_coverage, geography_code, reporting_year,
             data_year, scope, scope2_method, calorific_basis, factor_value, factor_unit, normalized_unit, methodology, source, version, updated_at)
           VALUES (gen_random_uuid(), $1::uuid, $2, $3, 'CO2e', 'all_ghg', 'TR', $4, $4, 1, 'not_applicable', $5, $6, $7, $8,
                   'E2E fixture — not a methodology', $9, $10, now())`,
          id,
          category,
          activityType,
          year,
          basis,
          value,
          factorUnit,
          normalizedUnit,
          TR_INPUTS_SOURCE,
          edition,
        );
      }
      // The Sm³ conversion agrees with the fixture's own reference NCV, as the
      // release validator requires of a real one (D5).
      await tx.$executeRawUnsafe(
        `INSERT INTO unit_conversions (id, release_id, category, activity_type, geography_code, reporting_year, data_year, from_unit, to_unit,
           multiplier, calorific_basis, basis)
         VALUES (gen_random_uuid(), $1::uuid, 'Natural Gas', 'natural_gas', 'TR', $2, $2, 'standard_cubic_metres', 'kWh', $3, 'net',
                 'E2E fixture — 9,000 kcal/Sm3 × 4.184 / 3,600')`,
        id,
        year,
        (f.referenceNcv * 4.184) / 3600,
      );
      const parameters = [
        ['reference_ncv', null, f.referenceNcv, 'kcal/Sm3', true],
        ['reference_gcv', null, f.referenceGcv, 'kcal/Sm3', true],
        // The billed GCV range the engine reads since LP4-02 PR5 (task 5.5).
        ['billed_gcv_min', null, f.billedGcvMin, 'kcal/Sm3', true],
        ['billed_gcv_max', null, f.billedGcvMax, 'kcal/Sm3', true],
        ['leak_rate', 'split_air_conditioner', f.splitDefaultRate, 'fraction', true],
        ['leak_rate', 'split_air_conditioner', f.splitAlternativeRate, 'fraction', false],
        ['leak_rate', 'fire_extinguisher', f.fireExtinguisherRate, 'fraction', true],
        ['leak_rate', 'fire_suppression_system', f.fireSystemRate, 'fraction', true],
        ['leak_rate', 'transformer_breaker', f.fireBreakerRate, 'fraction', true],
      ] as const;
      for (const [key, subject, value, unit, isDefault] of parameters) {
        await tx.$executeRawUnsafe(
          `INSERT INTO factor_parameters (id, release_id, key, subject, value, unit, is_default, source)
           VALUES (gen_random_uuid(), $1::uuid, $2, $3, $4, $5, $6, $7)`,
          id,
          key,
          subject,
          value,
          unit,
          isDefault,
          TR_INPUTS_SOURCE,
        );
      }
      await tx.$executeRawUnsafe('UPDATE factor_releases SET sealed_at = now() WHERE id = $1::uuid', id);
    }),
  );
}

/** Remove the TR inputs fixture, children first: the release key RESTRICTs. */
export async function cleanupTrInputsFixture(): Promise<void> {
  await removeTrInputsFixture(E2E_TR_INPUTS_EDITION);
}

// Full setup only. Leave shared editions such as FUEL-BULK to their own cleanup.
export async function cleanupAnnualDashboardFixtures() {
  await removeTrInputsFixture(null);
}

async function removeTrInputsFixture(edition: string | null) {
  await withOwner((owner) =>
    owner.$transaction(async (tx) => {
      const releases = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT id::text FROM factor_releases WHERE status = 'fixture' AND publisher = $1 AND
         (edition = $2::text OR ($2::text IS NULL AND
          edition ~ '^0000-E2E-(ANNUAL|FUEL)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'))`,
        E2E_FIXTURE_PUBLISHER,
        edition,
      );
      for (const { id } of releases) {
        await tx.$executeRawUnsafe('DELETE FROM emission_factors WHERE release_id = $1::uuid', id);
        await tx.$executeRawUnsafe('DELETE FROM unit_conversions WHERE release_id = $1::uuid', id);
        await tx.$executeRawUnsafe('DELETE FROM factor_parameters WHERE release_id = $1::uuid', id);
        await tx.$executeRawUnsafe('DELETE FROM factor_releases WHERE id = $1::uuid', id);
      }
    }),
  );
}

/** One row of a bulk-upload file, in the importer's own column order. */
export interface BulkRow {
  subsidiaryId: string;
  locationId?: string;
  reportingYear?: number;
  reportingPeriod?: string;
  periodValue: string;
  category?: string;
  activityValue: number | string;
  activityUnit?: string;
  varianceReason?: string;
  /** The optional invoice number and supplier columns (inc28-fuel-bulk D18). */
  invoiceNo?: string;
  supplier?: string;
}

/**
 * Build a CSV body in the spec rather than committing a fixture file.
 *
 * The rows have to carry live seed UUIDs and a period value the running spec
 * owns — both of which are constants in this file. A committed `.csv` would
 * hard-code one subsidiary and drift the first time the lanes move.
 */
export function buildBulkCsv(rows: BulkRow[]): Buffer {
  // The two reference columns only when a row names one, so every other spec
  // keeps posting the earlier template's shape (which the import still reads).
  const references = rows.some((r) => r.invoiceNo !== undefined || r.supplier !== undefined);
  const header =
    'subsidiaryId,locationId,reportingYear,reportingPeriod,periodValue,category,activityValue,activityUnit,varianceReason' +
    (references ? ',invoiceNo,supplier' : '');
  const lines = rows.map((r) =>
    [
      r.subsidiaryId,
      r.locationId ?? '',
      String(r.reportingYear ?? E2E_YEAR),
      r.reportingPeriod ?? E2E_PERIOD,
      r.periodValue,
      r.category ?? E2E_BULK_CATEGORY,
      String(r.activityValue),
      r.activityUnit ?? E2E_BULK_UNIT,
      r.varianceReason ?? '',
      ...(references ? [r.invoiceNo ?? '', r.supplier ?? ''] : []),
    ].join(','),
  );
  return Buffer.from([header, ...lines].join('\n'), 'utf8');
}

/**
 * Post a bulk import.
 *
 * `fieldName` is a parameter for one reason: the multipart field name is closed
 * over inside the class `FileInterceptor('file', …)` generates, so no unit test
 * can vary it and no browser can either — the web client always sends `file`.
 * Posting it as anything else is a property only this layer can check.
 */
export async function postBulkImport(
  request: APIRequestContext,
  token: string,
  opts: {
    buffer: Buffer;
    fileName?: string;
    mimeType?: string;
    dryRun: 'true' | 'false';
    fieldName?: string;
    /** The membership to import under (`bearer`); left out, the token's default. */
    membership?: string | null;
  },
) {
  return request.post(`${API_BASE}/bulk-upload/activity-records`, {
    headers: bearer(token, opts.membership),
    multipart: {
      [opts.fieldName ?? 'file']: {
        name: opts.fileName ?? 'bulk.csv',
        mimeType: opts.mimeType ?? 'text/csv',
        buffer: opts.buffer,
      },
      dryRun: opts.dryRun,
    },
  });
}

/** Attach the sample invoice to a record — the middle step of a committed record. */
export async function attachEvidence(
  request: APIRequestContext,
  token: string,
  recordId: string,
  /** The membership to attach under (`bearer`); left out, the token's default. */
  membership?: string | null,
): Promise<void> {
  const res = await request.post(`${API_BASE}/activity-records/${recordId}/evidence`, {
    headers: bearer(token, membership),
    multipart: {
      file: {
        name: 'sample-invoice.pdf',
        mimeType: 'application/pdf',
        buffer: readFileSync(EVIDENCE_FIXTURE),
      },
    },
  });
  if (!res.ok()) {
    throw new Error(`attachEvidence failed: ${res.status()} ${await res.text()}`);
  }
}

/**
 * Audit rows written since a timestamp.
 *
 * The per-record rows are invisible to the unit suite — the bulk services mock
 * the record service wholesale — so "every mutation writes an audit row", which
 * CLAUDE.md calls non-negotiable, is only checkable here.
 */
export async function readAuditSince(
  request: APIRequestContext,
  filter: { entity?: string; action?: string; since: string },
): Promise<{ entityId: string | null; action: string; diff: Record<string, unknown> }[]> {
  // The token is obtained here rather than taken as a parameter: reading the
  // trail is the masterkey's and the auditor's alone, and a caller passing the token they happened to
  // have produces a 403 that reads like a bug in the thing under test.
  const token = await getAccessToken(request, ADMIN_EMAIL);
  const search = new URLSearchParams({ limit: '200' });
  if (filter.entity) search.set('entity', filter.entity);
  if (filter.action) search.set('action', filter.action);
  const res = await request.get(`${API_BASE}/audit?${search.toString()}`, {
    headers: bearer(token),
  });
  if (!res.ok()) {
    throw new Error(`readAuditSince failed: ${res.status()} ${await res.text()}`);
  }
  // `{ items, total, limit, offset }` — read from the service rather than
  // guessed. The first version reached for `rows`, got `undefined`, and failed
  // as `rows.filter is not a function` three tests away from the cause.
  const { items } = (await res.json()) as {
    items: {
      createdAt: string;
      entityId: string | null;
      action: string;
      diff: Record<string, unknown>;
    }[];
  };
  return items.filter((r) => r.createdAt >= filter.since);
}

/** Read activity_records straight from PostgREST, past the API's own gates. */
export async function serviceReadRecords(
  request: APIRequestContext,
  query: string,
): Promise<Record<string, unknown>[]> {
  const { url } = supabaseEnv();
  assertLocalTarget(url);
  const service = process.env.E2E_SUPABASE_SERVICE_KEY;
  if (!service) throw new Error('E2E_SUPABASE_SERVICE_KEY not set (see playwright.config.ts env loader).');
  const res = await request.get(`${url}/rest/v1/activity_records?${query}`, {
    headers: { apikey: service, Authorization: `Bearer ${service}` },
  });
  if (!res.ok()) throw new Error(`serviceReadRecords failed: ${res.status()}`);
  return res.json();
}

/**
 * Delete records with the service role.
 *
 * Required, not a convenience: the API refuses to delete a `submitted` record,
 * and a bulk-submit spec's whole job is producing them. Left behind, they make
 * `lockPeriod` return 409 in a spec four files later, with an error that names
 * neither this file nor the record.
 */
export async function deleteRecordsAsService(
  request: APIRequestContext,
  ids: string[],
): Promise<void> {
  if (ids.length === 0) return;
  const { url } = supabaseEnv();
  assertLocalTarget(url);
  const service = process.env.E2E_SUPABASE_SERVICE_KEY;
  if (!service) throw new Error('E2E_SUPABASE_SERVICE_KEY not set (see playwright.config.ts env loader).');
  const list = ids.map((id) => `"${id}"`).join(',');
  // The files are read BEFORE the records go, as in `cleanupQuarterly`: the
  // records' LINKS cascade, and afterwards nothing says which files they held.
  // This helper once deleted the evidence ROWS and left the objects — one
  // leaked file per run, on a bucket that had already grown to 1501 objects
  // against 102 rows once before anyone counted.
  const files = await evidenceFilesFor(
    request,
    'select=id,storage_path,activity_record_evidence!inner(activity_record_id)' +
      `&activity_record_evidence.activity_record_id=in.(${list})`,
  );
  const batches = await importBatchIdsFor(request, `id=in.(${list})`);
  reportCleanup([
    await deleteRecordsAsOwner({ id: { in: ids } }),
    ...(await removeUnlinkedEvidence(request, files)),
    ...(await removeEmptiedImportBatches(request, batches)),
  ]);
}

/**
 * Move a draft to `submitted` as the database OWNER, past the API's submit
 * gate — the state a record of Mobile Combustion, Refrigerants or Fugitive Gas
 * could reach without a file before K3 (2026-11-10). Only the approve gate can
 * be shown on such a record, and the API offers no way to build one, by
 * design. Local or CI only, like every owner step; the caller deletes the
 * record with `deleteRecordsAsService`.
 */
export async function submitAsOwnerPastEvidenceGate(recordId: string): Promise<void> {
  const moved = await withOwner((owner) =>
    owner.$executeRawUnsafe(
      `UPDATE activity_records SET status = 'submitted', submitted_at = now() WHERE id = $1::uuid AND status = 'draft'`,
      recordId,
    ),
  );
  if (moved !== 1) throw new Error(`submitAsOwnerPastEvidenceGate: expected one draft ${recordId}, moved ${moved}`);
}

// Disposable import identities have the same membership choices as their seed model.
const bulkMembershipModels = new Map<string, string>();

function bulkAuthAdmin() {
  const { url } = supabaseEnv();
  assertLocalTarget(url);
  const service = process.env.E2E_SUPABASE_SERVICE_KEY;
  if (!service) throw new Error('Local Auth admin credentials are required for bulk fixtures.');
  return { url, headers: { apikey: service, Authorization: `Bearer ${service}` } };
}

async function deleteBulkAuth(id: string) {
  const { url, headers } = bulkAuthAdmin();
  const removed = await fetch(`${url}/auth/v1/admin/users/${id}`, { method: 'DELETE', headers, redirect: 'error' });
  if (!removed.ok && removed.status !== 404) throw new Error(`Bulk fixture Auth cleanup failed (${removed.status}).`);
}

// Recover even an Auth user created immediately before a worker was interrupted.
export async function cleanupBulkPrincipals() {
  const pattern = '^e2e-bulk-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}@tonyai[.]local$';
  await withOwner(async (db) => {
    const users = await db.$queryRawUnsafe<{ id: string }[]>('SELECT id::text FROM auth.users WHERE email ~ $1', pattern);
    try {
      for (const { id } of users) await deleteBulkAuth(id);
    } finally {
      await db.$executeRawUnsafe('DELETE FROM profiles WHERE email ~ $1', pattern);
    }
  });
}

export async function createBulkPrincipal(
  request: APIRequestContext,
  model: string,
  memberships?: ReadonlyArray<{ from: string; to: string }>,
) {
  const { url, headers } = bulkAuthAdmin();
  const email = `e2e-bulk-${randomUUID()}@tonyai.local`;
  const password = randomUUID();
  const created = await fetch(`${url}/auth/v1/admin/users`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, redirect: 'error',
    body: JSON.stringify({ email, password, email_confirm: true }),
  });
  if (!created.ok) throw new Error(`Bulk fixture Auth creation failed (${created.status}).`);
  const { id } = await created.json() as { id: string };
  let token: string | undefined;
  async function cleanup() {
    bulkMembershipModels.delete(email);
    if (token) tokenOwners.delete(token);
    try {
      await deleteBulkAuth(id);
    } finally {
      await withOwner((db) => db.$executeRawUnsafe('DELETE FROM profiles WHERE id = $1::uuid AND email = $2', id, email));
    }
  }
  try {
    await withOwner((db) => db.$transaction(async (tx) => {
      const count = await tx.$executeRawUnsafe(
        `INSERT INTO profiles (id, email, full_name, role, organisation_id, updated_at)
         SELECT $1::uuid, $2, full_name, role, organisation_id, now() FROM profiles WHERE email = $3`,
        id, email, model,
      );
      if (count !== 1) throw new Error(`Missing seed profile for bulk fixture: ${model}`);
      await tx.$executeRawUnsafe(
        `INSERT INTO user_subsidiary_access (user_id, subsidiary_id, organisation_id, categories, kind, role)
         SELECT $1::uuid, COALESCE(m.target, a.subsidiary_id), a.organisation_id, a.categories, a.kind, a.role
         FROM user_subsidiary_access a JOIN profiles p ON a.user_id = p.id
         LEFT JOIN unnest($3::uuid[], $4::uuid[]) m(source, target) ON m.source = a.subsidiary_id
         WHERE p.email = $2 AND ($3::uuid[] IS NULL OR m.target IS NOT NULL)`,
        id, model, memberships?.map(row => row.from) ?? null, memberships?.map(row => row.to) ?? null,
      );
    }));
    bulkMembershipModels.set(email, model);
    token = await getAccessToken(request, email, password);
    return { token, id, email, password, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/**
 * Delete a test company and its facilities (inc26-group-tree, RD9): a company
 * with a facility is not deleted, so each facility goes first, through its own
 * endpoint and audit row. For teardowns; the answer of the company's delete is
 * returned, so a spec may still assert it.
 */
export async function deleteCompanyWithFacilities(
  request: APIRequestContext,
  token: string,
  subsidiaryId: string,
): Promise<number> {
  const sites = await request.get(`${API_BASE}/locations?subsidiaryId=${encodeURIComponent(subsidiaryId)}`, { headers: bearer(token) });
  if (sites.ok()) {
    for (const site of (await sites.json()) as { id: string }[]) {
      await request.delete(`${API_BASE}/locations/${site.id}`, { headers: bearer(token) });
    }
  }
  return (await request.delete(`${API_BASE}/subsidiaries/${subsidiaryId}`, { headers: bearer(token) })).status();
}

// --- Fuel bulk (inc28-fuel-bulk) --------------------------------------------

/** The seed's two fuel accounts (`packages/db/prisma/seed.ts`): kept by every fuel teardown. */
export const SEED_FUEL_ACCOUNT_IDS = ['55555555-5555-5555-5555-5555555f0001', '55555555-5555-5555-5555-5555555f0002'] as const;

/**
 * The fuel uploads the specs made, one id a line, kept across runs so a
 * killed run's are removed by the next (git-ignored). Appended line by line,
 * so parallel workers never lose one another's.
 */
const FUEL_LEDGER = resolve(__dirname, '.fuel-e2e-ledger');

/** Record an upload a spec made (`POST /bulk-uploads` answered it): `cleanupFuelData` removes exactly these. */
export function recordFuelUpload(id: string): void {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error(`recordFuelUpload: not an upload id: ${id}`);
  appendFileSync(FUEL_LEDGER, `${id}\n`);
}

/**
 * Record every bulk upload this page stores (`POST /bulk-uploads`, phase3
 * D9), from the API's own answer, so `cleanupFuelData` removes it with its
 * staged rows, packages, records and stored file. Install before the upload.
 */
export function trackBulkUploads(page: Page): void {
  page.on('response', async (res) => {
    if (res.request().method() !== 'POST' || !res.ok() || !/\/api\/v1\/bulk-uploads$/.test(new URL(res.url()).pathname)) return;
    const body = (await res.json().catch(() => null)) as { id?: string } | null;
    if (body?.id) recordFuelUpload(body.id);
  });
}

// --- Bulk upload (phase3 D9–D12) ----------------------------------------------

/** The one category bulk upload opens in this phase (Bug Report v5 item 11). */
export const BULK_UPLOAD_CATEGORY = 'Mobile Combustion';

/** A spreadsheet the spec builds in code (synthetic, never a provider's file). */
export interface BulkFile {
  name: string;
  mimeType: string;
  buffer: Buffer;
}

export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/**
 * A CSV body from rows of cells, quoted where a cell needs it — the shape a
 * spreadsheet program saves. Built in the spec, never committed.
 */
export function csvFile(name: string, rows: ReadonlyArray<ReadonlyArray<string | number>>): BulkFile {
  const cell = (v: string | number) => {
    const s = String(v);
    return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  return { name, mimeType: 'text/csv', buffer: Buffer.from(rows.map((r) => r.map(cell).join(',')).join('\r\n'), 'utf8') };
}

/**
 * Stores a bulk upload's file as a draft (`POST /bulk-uploads`), as the file
 * step does, and records it for `cleanupFuelData`. Answers the draft.
 */
export async function createBulkUploadDraft(
  request: APIRequestContext,
  headers: Record<string, string>,
  file: BulkFile,
  category = BULK_UPLOAD_CATEGORY,
): Promise<{ id: string; existingDraft: boolean; file: { dataRows: number; columns: Array<{ index: number; header: string }> } | null }> {
  const created = await request.post(`${API_BASE}/bulk-uploads`, {
    headers,
    multipart: { file: { name: file.name, mimeType: file.mimeType, buffer: file.buffer }, category },
  });
  expect(created.status(), await created.text()).toBe(201);
  const draft = await created.json();
  recordFuelUpload(draft.id);
  return draft;
}

/**
 * The send's two halves, as the screen runs them: `POST /:id/send` with the
 * choices, then formation (`POST /:id/packages`) until no row is staged.
 * Answers the packages formed.
 */
export async function sendBulkUploadAndForm(
  request: APIRequestContext,
  headers: Record<string, string>,
  id: string,
  choices: Record<string, unknown>,
): Promise<Array<{ fuelBatchId: string; subsidiaryId: string; locationId: string | null; status: string }>> {
  const preview = await request.post(`${API_BASE}/bulk-uploads/${id}/preview`, { headers, data: choices });
  expect(preview.ok(), await preview.text()).toBe(true);
  const { previewToken } = await preview.json();
  const sendRes = await request.post(`${API_BASE}/bulk-uploads/${id}/send`, { headers, data: { ...choices, previewToken } });
  expect(sendRes.status(), await sendRes.text()).toBe(200);
  type Formation = { packages: Array<{ fuelBatchId: string; subsidiaryId: string; locationId: string | null; status: string }>; stagedRows: number };
  let formation = ((await sendRes.json()) as { formation: Formation | null }).formation;
  for (let step = 0; step < 10 && (formation === null || formation.stagedRows > 0); step += 1) {
    const res = await request.post(`${API_BASE}/bulk-uploads/${id}/packages`, { headers });
    expect(res.status(), await res.text()).toBe(200);
    formation = await res.json();
  }
  expect(formation?.stagedRows ?? 0).toBe(0);
  return formation?.packages ?? [];
}

/**
 * Deletes the saved bulk mappings (`/bulk-mappings`) of `category` saved at or
 * after `since` — those this run's uploads made — as `headers`' person (a
 * masterkey or a central reporter). Saved answers outlive an upload's
 * cleanup, so a spec that relies on a value being ASKED deletes what it saved.
 */
export async function deleteBulkMappingsSince(
  request: APIRequestContext,
  headers: Record<string, string>,
  since: number,
  category = BULK_UPLOAD_CATEGORY,
  savedBy?: string,
): Promise<void> {
  const res = await request.get(`${API_BASE}/bulk-mappings?${new URLSearchParams({ category })}`, { headers });
  if (!res.ok()) throw new Error(`list bulk mappings: ${res.status()} ${await res.text()}`);
  const mappings = (await res.json()) as Array<{ id: string; savedAt: string; updatedAt: string | null; savedBy: string }>;
  for (const m of mappings) {
    if (savedBy && m.savedBy !== savedBy) continue;
    if (Date.parse(m.savedAt) < since && (m.updatedAt === null || Date.parse(m.updatedAt) < since)) continue;
    const del = await request.delete(`${API_BASE}/bulk-mappings/${m.id}`, { headers });
    if (!del.ok()) throw new Error(`delete bulk mapping ${m.id}: ${del.status()} ${await del.text()}`);
  }
}

function recordedFuelUploads(): string[] {
  try {
    return [...new Set(readFileSync(FUEL_LEDGER, 'utf8').split('\n').map((l) => l.trim()).filter((l) => /^[0-9a-f-]{36}$/i.test(l)))];
  } catch {
    return [];
  }
}

/**
 * Remove what the fuel specs made, and only that (WP9 PR B reviews, P1): the
 * uploads they recorded (`recordFuelUpload`, `trackBulkUploads`) — never one
 * a developer made, whatever its file — their rows (replacements before what
 * they replace), the batches those rows formed and their records (each
 * deleted inside a step that declares its batch for the transaction — TA029
 * refuses even the owner otherwise, as `apps/api/test/int/db.ts` does it),
 * the accounts those uploads first created (their `bulk_import` audit rows'
 * `accountsFirstSeen`) once no row or batch is left on them — never the
 * seed's two, never an account made before — and the files the records held
 * once no record links them. A batch that also holds another upload's rows,
 * or a row of another upload replacing one of these, stops it with nothing
 * deleted. A bulk upload (`/bulk-uploads`, phase3) recorded the same way
 * goes with its staged rows, its packages and their records, and its stored
 * source file. Owner and service role, local only. The ledger is emptied once
 * its uploads are gone.
 */
export async function cleanupFuelData(request: APIRequestContext): Promise<void> {
  const { url } = supabaseEnv();
  assertLocalTarget(url);
  const recorded = recordedFuelUploads();
  if (recorded.length === 0) return;
  const scope = await withOwner(async (owner) => {
    const [org] = await owner.$queryRawUnsafe<Array<{ id: string }>>(
      'SELECT organisation_id::text AS id FROM subsidiaries WHERE id = $1::uuid',
      SUB.energy,
    );
    if (!org) throw new Error('cleanupFuelData: the seed organisation is missing');
    const imports = (
      await owner.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT id::text AS id FROM import_batches
          WHERE organisation_id = $1::uuid AND source IN ('shell', 'petrol_ofisi', 'tanker', 'bulk') AND id = ANY($2::uuid[])`,
        org.id,
        recorded,
      )
    ).map((r) => r.id);
    if (imports.length === 0) return { orgId: org.id, imports, batches: [] as string[], accounts: [] as string[], sources: [] as string[] };
    const batches = (
      await owner.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT DISTINCT fuel_batch_id::text AS id FROM fuel_rows WHERE import_batch_id = ANY($1::uuid[]) AND fuel_batch_id IS NOT NULL
         UNION SELECT id::text AS id FROM fuel_batches WHERE import_batch_id = ANY($1::uuid[])`,
        imports,
      )
    ).map((r) => r.id);
    // A bulk upload's stored source file (phase3 D9): removed with its import.
    const sources = (
      await owner.$queryRawUnsafe<Array<{ path: string }>>(
        `SELECT storage_path AS path FROM import_batches WHERE id = ANY($1::uuid[]) AND storage_path IS NOT NULL`,
        imports,
      )
    ).map((r) => r.path);
    const mixed = await owner.$queryRawUnsafe<Array<{ id: string }>>(
      `SELECT DISTINCT fuel_batch_id::text AS id FROM fuel_rows WHERE fuel_batch_id = ANY($1::uuid[]) AND NOT (import_batch_id = ANY($2::uuid[]))`,
      batches,
      imports,
    );
    // A row of another upload that replaces one of these keeps it alive: stop before deleting anything.
    const replacing = await owner.$queryRawUnsafe<Array<{ id: string }>>(
      `SELECT x.id::text AS id FROM fuel_rows x JOIN fuel_rows r ON x.replaces_id = r.id
        WHERE r.import_batch_id = ANY($1::uuid[]) AND NOT (x.import_batch_id = ANY($1::uuid[]))`,
      imports,
    );
    if (mixed.length > 0 || replacing.length > 0) {
      throw new Error(
        `cleanupFuelData: batch(es) ${mixed.map((m) => m.id).join(', ') || '—'} or row(s) ${replacing.map((m) => m.id).join(', ') || '—'} ` +
          "of an upload the specs did not make hold the specs' rows; nothing was deleted. Remove that data by hand, then run again.",
      );
    }
    // The accounts these uploads first created, by their own audit rows.
    const accounts = (
      await owner.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT DISTINCT a.id::text AS id
           FROM audit_log l
           JOIN import_batches i ON i.id::text = l.entity_id
           CROSS JOIN LATERAL jsonb_array_elements(COALESCE(l.diff -> 'fuelUpload' -> 'accountsFirstSeen', '[]'::jsonb)) seen
           JOIN fuel_accounts a ON a.organisation_id = i.organisation_id AND a.source = i.source AND a.code = seen ->> 'code'
          WHERE l.entity = 'import_batch' AND l.action = 'bulk_import' AND l.entity_id = ANY($1::text[])`,
        imports,
      )
    ).map((r) => r.id);
    return { orgId: org.id, imports, batches, accounts, sources };
  });
  const files = scope.batches.length
    ? await evidenceFilesFor(
        request,
        'select=id,storage_path,activity_record_evidence!inner(activity_records!inner(id))' +
          `&activity_record_evidence.activity_records.fuel_batch_id=in.(${scope.batches.join(',')})`,
      )
    : [];
  await withOwner(async (owner) => {
    for (const id of scope.batches) {
      await owner.$transaction(async (tx) => {
        await tx.$queryRawUnsafe(
          `SELECT set_config('tonyai.fuel_batch_step', $1::text || ':' || pg_current_xact_id()::text, true)`,
          id,
        );
        await tx.$executeRawUnsafe('DELETE FROM activity_records WHERE fuel_batch_id = $1::uuid', id);
      });
    }
    for (;;) {
      const removed = await owner.$executeRawUnsafe(
        `DELETE FROM fuel_rows r WHERE r.import_batch_id = ANY($1::uuid[])
           AND NOT EXISTS (SELECT 1 FROM fuel_rows x WHERE x.replaces_id = r.id)`,
        scope.imports,
      );
      if (removed === 0) break;
    }
    // A bulk upload's staged rows name its packages: they go first.
    await owner.$executeRawUnsafe('DELETE FROM bulk_rows WHERE import_batch_id = ANY($1::uuid[])', scope.imports);
    await owner.$executeRawUnsafe('DELETE FROM fuel_batches WHERE id = ANY($1::uuid[])', scope.batches);
    await owner.$executeRawUnsafe(
      `DELETE FROM fuel_accounts a WHERE a.id = ANY($1::uuid[]) AND NOT (a.id = ANY($2::uuid[]))
         AND NOT EXISTS (SELECT 1 FROM fuel_rows r WHERE r.fuel_account_id = a.id)
         AND NOT EXISTS (SELECT 1 FROM fuel_batches b WHERE b.fuel_account_id = a.id)`,
      scope.accounts,
      [...SEED_FUEL_ACCOUNT_IDS],
    );
    await owner.$executeRawUnsafe('DELETE FROM import_batches WHERE id = ANY($1::uuid[])', scope.imports);
  });
  const service = process.env.E2E_SUPABASE_SERVICE_KEY as string;
  const sourceFiles =
    scope.sources.length === 0
      ? null
      : await (async () => {
          const r = await request.delete(`${url}/storage/v1/object/import-sources`, {
            headers: { apikey: service, Authorization: `Bearer ${service}`, 'Content-Type': 'application/json' },
            data: { prefixes: scope.sources },
          });
          return r.ok() ? null : `${r.status()} removing bulk upload source files — ${await r.text()}`;
        })();
  reportCleanup([...(await removeUnlinkedEvidence(request, files)), sourceFiles]);
  // Every recorded upload is gone (or was never stored): start the ledger again.
  writeFileSync(FUEL_LEDGER, '');
}

/**
 * A TR fixture release pricing the fuel-and-usage pairs (inc28-fuel-bulk D6)
 * in 2025 — the provider files' year — and in `E2E_YEAR`, the Data Entry
 * lane. CI's database holds no Türkiye release, so without it every fuel row
 * would be held `no_factor`; a local database holding the authoritative TR
 * release prices from that one instead, since a fixture ranks below every
 * other status. The specs therefore read each figure back from the API and
 * never assert a factor.
 *
 * **None of these numbers is an emission factor**: round values, labelled a
 * test fixture in every field, removed by `cleanupFuelFactorFixture`.
 */
export const E2E_FUEL_FACTOR_EDITION = '0000-E2E-FUEL-BULK';
const FUEL_FIXTURE_SOURCE = 'E2E FIXTURE — not a real emission factor, not for reporting';

export async function seedFuelFactorFixture(edition = E2E_FUEL_FACTOR_EDITION): Promise<void> {
  await cleanupFuelFactorFixture(edition);
  const rows = [
    ['Mobile Combustion', 'on_road_diesel', 3, 'kgCO2e/litre', 'litres'],
    ['Mobile Combustion', 'off_road_diesel', 4, 'kgCO2e/litre', 'litres'],
    ['Mobile Combustion', 'on_road_petrol', 2, 'kgCO2e/litre', 'litres'],
    ['Mobile Combustion', 'off_road_petrol', 5, 'kgCO2e/litre', 'litres'],
    ['Mobile Combustion', 'on_road_lpg', 1.5, 'kgCO2e/litre', 'litres'],
    ['Mobile Combustion', 'marine_gas_oil', 3, 'kgCO2e/kg', 'kg'],
    ['Fuel', 'diesel', 3, 'kgCO2e/litre', 'litres'],
    ['Fuel', 'petrol', 2, 'kgCO2e/litre', 'litres'],
    ['Fuel', 'lpg', 3, 'kgCO2e/kg', 'kg'],
  ] as const;
  await withOwner((owner) =>
    owner.$transaction(async (tx) => {
      const id = randomUUID();
      await tx.$executeRawUnsafe(
        `INSERT INTO factor_releases (id, publisher, title, edition, ordinal, status, notes)
         SELECT $1::uuid, $2, 'End-to-end test fixture: TR fuel and usage pairs', $3, COALESCE(max(ordinal), 0) + 1, 'fixture',
                'Written by the e2e suite and deleted by its teardown. Not a source.'
           FROM factor_releases WHERE publisher = $2`,
        id,
        E2E_FIXTURE_PUBLISHER,
        edition,
      );
      for (const year of [2025, E2E_YEAR]) {
        for (const [category, activityType, value, factorUnit, normalizedUnit] of rows) {
          await tx.$executeRawUnsafe(
            `INSERT INTO emission_factors (id, release_id, category, activity_type, gas, gas_coverage, geography_code, reporting_year,
               data_year, scope, scope2_method, calorific_basis, factor_value, factor_unit, normalized_unit, methodology, source, version, updated_at)
             VALUES (gen_random_uuid(), $1::uuid, $2, $3, 'CO2e', 'all_ghg', 'TR', $4, $4, 1, 'not_applicable', 'not_applicable', $5, $6, $7,
                     'E2E fixture — not a methodology', $8, $9, now())`,
            id,
            category,
            activityType,
            year,
            value,
            factorUnit,
            normalizedUnit,
            FUEL_FIXTURE_SOURCE,
            edition,
          );
        }
      }
      await tx.$executeRawUnsafe('UPDATE factor_releases SET sealed_at = now() WHERE id = $1::uuid', id);
    }),
  );
}

/** Remove the fuel fixture release, its factors first (the release key RESTRICTs). */
export async function cleanupFuelFactorFixture(edition = E2E_FUEL_FACTOR_EDITION): Promise<void> {
  await withOwner((owner) =>
    owner.$transaction(async (tx) => {
      const releases = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT id::text FROM factor_releases WHERE status = 'fixture' AND publisher = $1 AND edition = $2`,
        E2E_FIXTURE_PUBLISHER,
        edition,
      );
      for (const { id } of releases) {
        await tx.$executeRawUnsafe('DELETE FROM emission_factors WHERE release_id = $1::uuid', id);
        await tx.$executeRawUnsafe('DELETE FROM factor_releases WHERE id = $1::uuid', id);
      }
    }),
  );
}

/**
 * Makes a company a STORED associate, as the owner (Phase 3, Bug Report v5 item
 * 08): no API write makes one any more, and a stored associate keeps every
 * rule. TA018 still refuses it for a company in use. Local databases only.
 */
export async function storeAssociate(subsidiaryId: string, sharePercent: number | null = null): Promise<void> {
  await withOwner((owner) =>
    owner.$executeRawUnsafe(
      `UPDATE subsidiaries SET control = 'associate', share_percent = $2::numeric WHERE id = $1::uuid`,
      subsidiaryId,
      sharePercent,
    ),
  );
}

// Local or CI loopback only. withOwner calls assertLocalDatabase before connecting.
export async function assertDashboardYearOpen(organisationId: string, year: number) {
  const closed = await withOwner((db) =>
    db.$queryRawUnsafe<unknown[]>(
      'SELECT id FROM reporting_year_closures WHERE organisation_id=$1::uuid AND reporting_year=$2 AND reopened_at IS NULL',
      organisationId,
      year,
    ),
  );
  if (closed.length) throw new Error('Annual fixture requires an open year');
}

// Local or CI loopback only, L02. Both IDs come from the immediately preceding creates.
export async function prepareMarchSite(organisation: string, company: string, site: string) {
  await assertDashboardYearOpen(organisation, 2026);
  const rows = await withOwner((db) =>
    db.$queryRawUnsafe<{ id: string; subsidiary_id: string }[]>(
      `UPDATE locations l SET created_at='2026-02-01T00:00:00Z' FROM subsidiaries s
   WHERE l.id=$1::uuid AND l.subsidiary_id=$2::uuid AND s.id=l.subsidiary_id
   AND s.organisation_id=$3::uuid AND s.legal_name LIKE 'E2E Test Co%' AND l.name LIKE 'E2E %'
   RETURNING l.id,l.subsidiary_id`,
      site,
      company,
      organisation,
    ),
  );
  expect(rows).toEqual([{ id: site, subsidiary_id: company }]);
}

export async function disposableDashboardCompany(
  request: APIRequestContext,
  geographyCode: string,
  year = E2E_YEAR,
  parentId?: string,
  nodeType?: string,
) {
  const token = await getAccessToken(request, ADMIN_EMAIL);
  const headers = bearer(token);
  const tree = await request.get(API_BASE + '/company-tree', { headers });
  expect(tree.status()).toBe(200);
  const { organisationId } = await tree.json();
  expect(organisationId).toBeTruthy();
  const guard = () => assertDashboardYearOpen(organisationId, year);
  const name = 'E2E Test Co Annual ' + Date.now();
  await guard();
  const res = await request.post(API_BASE + '/subsidiaries', {
    headers,
    data: {
      legalName: name,
      tradingName: name,
      sector: 'E2E',
      geographyCode,
      reportingStatus: 'active',
      parentId,
      nodeType,
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  const { id } = await res.json();
  expect(id).toBeTruthy();
  return { token, headers, id, name, guard, organisationId };
}
// Local or CI loopback only. Keep both original retirement fields for the L04 comparison.
export async function legacyDashboardSite(
  organisation: string,
  company: string,
  site: string,
  actor: string,
  year: number,
) {
  await assertDashboardYearOpen(organisation, year);
  const rows = await withOwner((db) =>
    db.$queryRawUnsafe<{ id: string; retiredAt: Date; retiredBy: string }[]>(
      `UPDATE locations l SET retired_at=now(),retired_by=p.id FROM subsidiaries s, profiles p
   WHERE s.id=$1::uuid AND l.subsidiary_id=s.id AND l.id=$2::uuid AND p.id=$3::uuid
   AND s.organisation_id=$4::uuid AND p.organisation_id=s.organisation_id
   AND s.legal_name LIKE 'E2E Test Co%' AND l.name LIKE 'E2E %' AND p.email LIKE 'e2e-bulk-%@tonyai.local'
   AND l.last_operating_month IS NULL AND l.retired_at IS NULL AND l.created_at<=now()
   RETURNING l.id,l.retired_at AS "retiredAt",l.retired_by AS "retiredBy"`,
      company,
      site,
      actor,
      organisation,
    ),
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ id: site, retiredBy: actor });
  return { retiredAt: rows[0].retiredAt.toISOString(), retiredBy: actor };
}

// Supplemental local negative evidence only. withOwner checks assertLocalDatabase.
export async function createHistoricalUndocumentedApproval(
  request: APIRequestContext,
  company: Awaited<ReturnType<typeof disposableDashboardCompany>>,
  created: string[],
) {
  const { headers, id: subsidiaryId, guard, organisationId } = company;
  await guard();
  const draft = await request.post(API_BASE + '/activity-records', {
    headers,
    data: {
      subsidiaryId,
      reportingYear: 2025,
      reportingPeriod: 'monthly',
      periodValue: 'January',
      category: 'Electricity',
      activityValue: 10,
      activityUnit: 'kWh',
    },
  });
  expect(draft.status(), await draft.text()).toBe(201);
  const { id } = await draft.json();
  created.push(id);
  await guard();
  await withOwner((owner) =>
    owner.$transaction(async (tx) => {
      expect(
        await tx.$executeRawUnsafe(
          `UPDATE activity_records a SET status='submitted', submitted_at=now(), submission_count=1
 FROM subsidiaries s WHERE a.id=$1::uuid AND a.subsidiary_id=$2::uuid
 AND s.id=a.subsidiary_id AND s.organisation_id=$3::uuid
 AND s.legal_name LIKE 'E2E Test Co%' AND a.status='draft'`,
          id,
          subsidiaryId,
          organisationId,
        ),
      ).toBe(1);
      expect(
        await tx.$executeRawUnsafe(
          `UPDATE activity_records a SET status='approved'
 FROM subsidiaries s WHERE a.id=$1::uuid AND a.subsidiary_id=$2::uuid
 AND s.id=a.subsidiary_id AND s.organisation_id=$3::uuid
 AND s.legal_name LIKE 'E2E Test Co%' AND a.status='submitted'`,
          id,
          subsidiaryId,
          organisationId,
        ),
      ).toBe(1);
    }),
  );
  return id;
}
