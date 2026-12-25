// The Infrastructure workflow runs the full tests, but it is path-filtered and so cannot be a
// required check. This runs in CI's required `build` job: a refused record cannot be merged.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('the committed production settings record is complete and allowed', () => {
  const script = fileURLToPath(new URL('../scripts/production_settings.py', import.meta.url));
  const result = spawnSync('python3', ['-B', script, 'validate'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^PASS: /);
});
