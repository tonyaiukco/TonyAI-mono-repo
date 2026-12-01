/**
 * phase3 (design D1, D3; task 3.5): a person's role is held per company, on
 * the access row, and the guard sets the role of the selected membership on
 * every request. `profiles.role` is an organisation-wide role or, for a person
 * with company roles, a derived value that no rule may read for a company
 * decision. This spec fails on any read of the profile's role in API source
 * outside the modules that resolve roles, each listed with what it reads it
 * for. A new read belongs in one of them, or reads `user.role` (the request's
 * role) or the access row's role instead.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = resolve(__dirname, '..');

/** The modules that may read `profiles.role`, and what for. */
const ALLOWED: Readonly<Record<string, string>> = {
  'auth/auth.guard.ts': 'resolves the selected membership: organisation-wide role, else the row of the selected company',
  'auth/access-admin.service.ts': 'the one writer of roles: changes, invitations, the derived role, the actor re-read',
  'auth/auth.controller.ts': "the account read: whether the account's role is organisation-wide, to list its memberships",
  'activity-records/record-approver.ts': "the approver rule: an author's or decider's organisation-wide role, else its company row",
  'central-reporting/record-entities.ts': "the author's lock at a write: whether the account is (still) organisation-wide",
  'users/users-query.service.ts': 'the users list: organisation-wide accounts apart from accounts with company roles',
  'onboarding/onboarding-operator.ts': "the operator's provisioning CLI: whether an address already has an account, and its role",
};

/** Reads of the profile's role: in SQL through the `profiles p` alias, and in Prisma. */
const READS: readonly RegExp[] = [
  /\bp\.role\b/,
  /\bp\."role"/,
  /\bprofile\??\.role\b/,
  /\bprofile:\s*\{[^}]*\brole\s*:/,
  /\.profile\.(?:findUnique|findFirst|findMany|count)\(\{[\s\S]{0,600}?\brole\s*:/,
  // A where on the account's role (the profile is the one model with a role filter).
  /\brole:\s*\{\s*in:/,
];

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return name.endsWith('.ts') && !name.endsWith('.spec.ts') ? [path] : [];
  });
}

describe("reads of the profile's role (phase3 design D1, D3)", () => {
  const files = sources(SRC).map((path) => ({ path: relative(SRC, path).split('\\').join('/'), text: readFileSync(path, 'utf8') }));

  it('happen only in the modules that resolve roles', () => {
    const offending = files
      .filter((f) => !(f.path in ALLOWED))
      .flatMap((f) => READS.filter((re) => re.test(f.text)).map((re) => `${f.path}: ${re.source}`));
    expect(offending).toEqual([]);
  });

  it('every allowed module still exists and still reads it (a stale entry is removed, not kept)', () => {
    for (const path of Object.keys(ALLOWED)) {
      const file = files.find((f) => f.path === path);
      expect(file, path).toBeDefined();
      expect(READS.some((re) => re.test(file!.text)), path).toBe(true);
    }
  });

  it('catches the forms it is meant to catch', () => {
    const caught = (text: string) => READS.some((re) => re.test(text));
    expect(caught("SELECT p.role::text FROM profiles p")).toBe(true);
    expect(caught('if (profile?.role === "super_admin")')).toBe(true);
    expect(caught("where: { profile: { role: 'standard_user' } }")).toBe(true);
    expect(caught("this.prisma.profile.findMany({ where: { organisationId }, select: { id: true, role: true } })")).toBe(true);
    expect(caught("{ organisationId, role: { in: ['masterkey'] } }")).toBe(true);
    expect(caught('if (user.role === "super_admin")')).toBe(false);
    expect(caught("select: { kind: true, role: true }")).toBe(false);
  });
});
