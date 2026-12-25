import { describe, expect, it } from 'vitest';
import { companyInitials } from './company-logo-view';

describe('a company without a logo is shown by its initial (Phase 3, item 08)', () => {
  it('the short name\'s first letter', () => {
    expect(companyInitials('Metal', 'Sınamacı Metal Rafineri A.Ş.')).toBe('M');
  });
  it('the legal name\'s when there is no short name, Turkish letters upper-cased as Turkish', () => {
    expect(companyInitials(null, 'ılgaz')).toBe('I');
    expect(companyInitials('  ', 'istanbul')).toBe('İ');
  });
});
