import { describe, expect, it } from 'vitest';
import { derivedAccountRole } from './access-admin.service';

/**
 * The profile's derived role (phase3 design D1): super_admin when any company
 * row holds it, else standard_user for any company row, else the role a grant
 * names — a grant row never lifts a person with company rows (qa review F5, X5).
 */
describe('derivedAccountRole', () => {
  it('a super_admin row anywhere makes the account super_admin', () => {
    expect(derivedAccountRole([
      { kind: 'assigned', role: 'standard_user' },
      { kind: 'assigned', role: 'super_admin' },
    ])).toBe('super_admin');
  });

  it('a grant naming super_admin never lifts a standard user with a company row', () => {
    expect(derivedAccountRole([
      { kind: 'assigned', role: 'standard_user' },
      { kind: 'central_reporter', role: 'super_admin' },
    ])).toBe('standard_user');
  });

  it('a person with grant rows only takes the role the grant names', () => {
    expect(derivedAccountRole([{ kind: 'central_reporter', role: 'super_admin' }])).toBe('super_admin');
    expect(derivedAccountRole([{ kind: 'central_reporter', role: 'standard_user' }])).toBe('standard_user');
  });

  it('no rows: no company role', () => {
    expect(derivedAccountRole([])).toBeNull();
  });
});
