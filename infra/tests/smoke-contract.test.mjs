import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PUBLIC_PARENT_DOMAIN, validateSmoke } from '../scripts/smoke-contract.mjs';

const fixture = () => ({
  mode: 'staging', sourceSha: 'a'.repeat(40), projectRef: 'abcdefghijklmnopqrst',
  web: 'https://tonyai-staging-web.real.swedencentral.azurecontainerapps.io',
  api: 'https://tonyai-staging-api.real.swedencentral.azurecontainerapps.io/api/v1',
  supabase: 'https://abcdefghijklmnopqrst.supabase.co',
  tenants: [0, 1].map(() => {
    const organisationId = randomUUID();
    const userId = randomUUID();
    return { userId, organisationId, subsidiaryId: randomUUID(),
      email: `lp2-smoke-${userId}@tonyai.test`, name: `LP2 smoke ${organisationId}` };
  }),
});

test('accepts dedicated disjoint staging tenants; rejects production, redirects and demo identities', () => {
  assert.equal(validateSmoke(fixture()).mode, 'staging');
  for (const [field, value] of [['mode', 'production'], ['web', 'https://evil.test'], ['api', 'https://evil.test'],
    ['supabase', 'https://abcdefghijklmnopqrst.supabase.co@evil.test'], ['projectRef', 'foreign'], ['sourceSha', 'latest']]) {
    assert.throws(() => validateSmoke({ ...fixture(), [field]: value }));
  }
  for (const field of ['userId', 'organisationId', 'subsidiaryId', 'email', 'name']) {
    const target = fixture(); target.tenants[0][field] = 'demo';
    assert.throws(() => validateSmoke(target));
  }
  for (const count of [0, 1, 3]) {
    const target = fixture(); target.tenants = Array.from({ length: count }, () => fixture().tenants[0]);
    assert.throws(() => validateSmoke(target));
  }
  const duplicate = fixture(); duplicate.tenants[1] = duplicate.tenants[0];
  assert.throws(() => validateSmoke(duplicate));
  const wrongEmail = fixture(); wrongEmail.tenants[0].email = wrongEmail.tenants[1].email;
  assert.throws(() => validateSmoke(wrongEmail));
});

test('the retired self-hosted QA mode and its r02 database host are refused (D-20261210-03)', () => {
  const retired = { ...fixture(), mode: 'qa-sweden', releaseId: 'qa001', apiDigest: `sha256:${'b'.repeat(64)}`,
    webDigest: `sha256:${'c'.repeat(64)}`, dbCaSha256: 'd'.repeat(64),
    supabase: 'https://tonyai-staging-cb7efc2f-r02.swedencentral.cloudapp.azure.com' };
  delete retired.projectRef;
  assert.throws(() => validateSmoke(retired), /Invalid staging smoke target/);
  assert.throws(() => validateSmoke({ ...retired, mode: 'staging', projectRef: 'abcdefghijklmnopqrst' }),
    /Invalid staging smoke target/);
});

test('local demo mode requires CI and three exact loopback origins', () => {
  const target = { mode: 'ci-local', web: 'http://localhost:3000', api: 'http://localhost:3001/api/v1', supabase: 'http://localhost:54321' };
  const previous = process.env.CI;
  try {
    process.env.CI = 'false'; assert.throws(() => validateSmoke(target));
    process.env.CI = 'true'; assert.equal(validateSmoke(target), target);
    for (const field of ['web', 'api', 'supabase']) {
      assert.throws(() => validateSmoke({ ...target, [field]: 'https://project.invalid' }));
    }
  } finally { if (previous === undefined) delete process.env.CI; else process.env.CI = previous; }
});

const publicFixture = () => ({ ...fixture(), web: 'https://qa.tonyai.io', api: 'https://api.qa.tonyai.io/api/v1' });

test('a bound public host pair under the parent domain is accepted', () => {
  assert.equal(validateSmoke(publicFixture()).web, 'https://qa.tonyai.io');
});

test('public hosts outside the parent domain, reused or unpaired are refused', () => {
  for (const change of [
    { web: 'https://qa.example.com' },
    { api: 'https://api.qa.example.com/api/v1' },
    { web: 'https://qa.tonyai.io.evil.com' },
    { api: 'https://qa.tonyai.io/api/v1' },
    { api: 'https://api.qa.tonyai.io' },
    { api: 'https://tonyai-staging-api.real.swedencentral.azurecontainerapps.io/api/v1' },
    { web: 'https://tonyai.io' },
    { web: 'http://qa.tonyai.io' },
  ]) {
    assert.throws(() => validateSmoke({ ...publicFixture(), ...change }), /Invalid staging smoke target/, JSON.stringify(change));
  }
});

test('the inlined parent domain matches the reviewed config', () => {
  const config = JSON.parse(readFileSync(new URL('../config/public-hosts.json', import.meta.url), 'utf8'));
  assert.equal(PUBLIC_PARENT_DOMAIN, config.parent_domain);
});
