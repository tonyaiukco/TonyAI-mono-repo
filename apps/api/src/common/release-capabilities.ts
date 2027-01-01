/**
 * The capabilities an environment has switched on (product package plan,
 * "Release controls"): one closed list, so a release that writes a new kind of
 * data is deployed first and enabled later, once the image it could fall back
 * to is known to read that data. A name that is not in the setting is off.
 *
 * Read ONCE, at boot, like the factor policy: `main.ts` asks before Nest is
 * built, so a name this release does not know stops the API from starting.
 *
 * Each name has a reader marker under `infra/config/release-capabilities/`,
 * which the rollback tool requires of the release it returns to; the names here
 * and in `infra/scripts/release_capabilities.py` are held equal by a test.
 */
export const RELEASE_CAPABILITIES = ['natural_gas_v31'] as const;
export type ReleaseCapability = (typeof RELEASE_CAPABILITIES)[number];
export type EnabledCapabilities = ReadonlySet<ReleaseCapability>;

/** Injection token for the set this process runs with. */
export const ENABLED_CAPABILITIES = Symbol('ENABLED_CAPABILITIES');

export const NO_CAPABILITIES: EnabledCapabilities = new Set();

export class ReleaseCapabilityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReleaseCapabilityError';
  }
}

/** A name as a log may show it: never free text from the environment. */
function printable(name: string): string {
  return /^[A-Za-z0-9_.-]{1,64}$/.test(name) ? name : '(unprintable name)';
}

/** `name,name`, exactly: no spaces, no empty entry, no name twice. Unset or empty enables nothing. */
export function parseEnabledCapabilities(raw: string | undefined): EnabledCapabilities {
  if (raw === undefined || raw === '') return NO_CAPABILITIES;
  const enabled = new Set<ReleaseCapability>();
  for (const name of raw.split(',')) {
    const known = RELEASE_CAPABILITIES.find((capability) => capability === name);
    if (known === undefined) {
      throw new ReleaseCapabilityError(`ENABLED_CAPABILITIES names an unknown capability: ${printable(name)}`);
    }
    if (enabled.has(known)) {
      throw new ReleaseCapabilityError(`ENABLED_CAPABILITIES names a capability twice: ${known}`);
    }
    enabled.add(known);
  }
  return enabled;
}

let bootCapabilities: EnabledCapabilities | undefined;

/** The process's capabilities, read from `process.env` the first time and never again. */
export function bootEnabledCapabilities(): EnabledCapabilities {
  bootCapabilities ??= parseEnabledCapabilities(process.env.ENABLED_CAPABILITIES);
  return bootCapabilities;
}
