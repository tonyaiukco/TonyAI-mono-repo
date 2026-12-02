// The managed API runs from apps/api with its effective environment loaded.
import { isLoopbackUrl, RUNTIME_ROLE, urlUser } from '../packages/db/scripts/runtime-role.mjs';

const url = process.env.DATABASE_URL;
if (!url || !isLoopbackUrl(url) || urlUser(url) !== RUNTIME_ROLE) {
  throw new Error('Playwright requires a loopback DATABASE_URL using tonyai_runtime.');
}
